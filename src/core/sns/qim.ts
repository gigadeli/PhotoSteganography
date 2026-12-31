import { u16le } from '../bytes.ts'
import { publicKey, Stream } from '../crypto.ts'
import { shuffle } from '../layout.ts'
import type { Grid } from './grid.ts'

export interface Profile {
  id: number
  name: string
  /** 長辺のブロック数 */
  longBlocks: number
  /** ブロックあたりの係数の数(ジグザグ 1 から) */
  coefficients: number
  /** QIM の格子の周期 */
  step: number
  /** 符号の最低反復回数 */
  repeat: number
}

export const STANDARD: Profile = { id: 1, name: '標準', longBlocks: 96, coefficients: 6, step: 30, repeat: 2 }
export const LOW_RESOLUTION: Profile = { id: 2, name: '低解像度向け', longBlocks: 64, coefficients: 9, step: 30, repeat: 2 }

/** 1 つの格子に対する公開配置(§9.4)。鍵には依存しない */
export interface Placement {
  dither: Float64Array
  /** 符号の i 番目の反復先の要素番号 */
  order: Uint32Array
}

export function elementCount(profile: Profile, grid: Grid): number {
  return grid.columns * grid.rows * profile.coefficients
}

export function placement(profile: Profile, grid: Grid): Placement {
  const n = elementCount(profile, grid)
  const stream = new Stream(
    publicKey('sns-layout', Uint8Array.of(profile.id), u16le(grid.columns), u16le(grid.rows)),
  )
  const dither = new Float64Array(n)
  for (let i = 0; i < n; i++) dither[i] = (stream.next() / 4294967296) * profile.step
  const order = Uint32Array.from({ length: n }, (_, i) => i)
  shuffle(order, stream)
  return { dither, order }
}

/** 符号列を要素数まで繰り返して、各要素が運ぶビットを決める */
export function spread(code: Uint8Array, { order }: Placement): Uint8Array {
  const bits = new Uint8Array(order.length)
  for (let i = 0; i < order.length; i++) bits[order[i]] = code[i % code.length]
  return bits
}

/** 各係数を、運ぶビットの格子 `dither + bit * D/2 + kD` の最も近い点へ動かすための差分 */
export function quantizeShift(
  values: Float64Array,
  bits: Uint8Array,
  { dither }: Placement,
  step: number,
): Float64Array {
  return values.map((value, i) => {
    const phase = value - dither[i] - (bits[i] * step) / 2
    return Math.round(phase / step) * step - phase
  })
}

/** 軟値 `cos(2π(係数 - d) / D)`。正ならビット 0 */
export function softValues(values: Float64Array, { dither }: Placement, step: number): Float64Array {
  return values.map((value, i) => Math.cos((2 * Math.PI * (value - dither[i])) / step))
}

/** 反復した分を符号の位置ごとに足し合わせる */
export function gatherSoft(soft: Float64Array, { order }: Placement, codeLength: number): Float64Array {
  const sums = new Float64Array(codeLength)
  for (let i = 0; i < order.length; i++) sums[i % codeLength] += soft[order[i]]
  return sums
}
