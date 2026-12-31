/** 縦横比だけから作る正規格子と、その上の DCT(§9.3)。絶対解像度に依存しない */

export interface Grid {
  /** 横と縦のブロック数 */
  columns: number
  rows: number
}

/** 長辺のブロック数。粗いほど縮小と再圧縮に強いが、入る量が減り、変更の粒が大きくなる */
export const LONG_BLOCKS = 28

/** 画像の縦横比に合う格子。`offset` は抽出側が丸めの違いを試すための短辺の補正 */
export function gridFor(width: number, height: number, offset = 0, longBlocks = LONG_BLOCKS): Grid | null {
  const long = Math.max(width, height)
  const short = Math.min(width, height)
  const shortBlocks = Math.floor((longBlocks * short) / long + 0.5) + offset
  if (shortBlocks < 1) return null
  return width >= height
    ? { columns: longBlocks, rows: shortBlocks }
    : { columns: shortBlocks, rows: longBlocks }
}

interface Taps {
  count: number
  index: Int32Array
  weight: Float32Array
}

/** 三角フィルターの係数。範囲外は端の画素を使う */
function triangleTaps(from: number, to: number): Taps {
  const scale = from / to
  const radius = Math.max(1, scale)
  const count = Math.ceil(radius) * 2 + 1
  const index = new Int32Array(count * to)
  const weight = new Float32Array(count * to)
  for (let d = 0; d < to; d++) {
    const center = (d + 0.5) * scale - 0.5
    const first = Math.ceil(center - radius)
    let sum = 0
    for (let k = 0; k < count; k++) sum += Math.max(0, 1 - Math.abs(first + k - center) / radius)
    for (let k = 0; k < count; k++) {
      const i = first + k
      index[d * count + k] = Math.min(from - 1, Math.max(0, i))
      weight[d * count + k] = Math.max(0, 1 - Math.abs(i - center) / radius) / sum
    }
  }
  return { count, index, weight }
}

/** 分離型の三角フィルターによるリサイズ */
export function resizePlane(
  plane: Float32Array,
  width: number,
  height: number,
  toWidth: number,
  toHeight: number,
): Float32Array {
  const horizontal = triangleTaps(width, toWidth)
  const middle = new Float32Array(toWidth * height)
  for (let y = 0; y < height; y++) {
    const row = y * width
    for (let x = 0; x < toWidth; x++) {
      let sum = 0
      for (let k = x * horizontal.count, end = k + horizontal.count; k < end; k++) {
        sum += plane[row + horizontal.index[k]] * horizontal.weight[k]
      }
      middle[y * toWidth + x] = sum
    }
  }

  const vertical = triangleTaps(height, toHeight)
  const out = new Float32Array(toWidth * toHeight)
  for (let y = 0; y < toHeight; y++) {
    const target = out.subarray(y * toWidth, (y + 1) * toWidth)
    for (let k = y * vertical.count, end = k + vertical.count; k < end; k++) {
      const weight = vertical.weight[k]
      if (weight === 0) continue
      const source = vertical.index[k] * toWidth
      for (let x = 0; x < toWidth; x++) target[x] += middle[source + x] * weight
    }
  }
  return out
}

/** ジグザグ順の k 番目の位置(行 * 8 + 列) */
export const ZIGZAG = Uint8Array.of(
  0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28,
  35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47,
  55, 62, 63,
)

/** 正規直交 DCT の基底。BASIS[u * 8 + x] */
const BASIS = Float64Array.from({ length: 64 }, (_, i) => {
  const u = i >> 3
  const x = i & 7
  return (u === 0 ? Math.SQRT1_2 : 1) * 0.5 * Math.cos(((2 * x + 1) * u * Math.PI) / 16)
})

/** ジグザグ k 番目の基底画像(8×8) */
function basisImage(k: number): Float64Array {
  const v = ZIGZAG[k] >> 3
  const u = ZIGZAG[k] & 7
  return Float64Array.from({ length: 64 }, (_, i) => BASIS[v * 8 + (i >> 3)] * BASIS[u * 8 + (i & 7)])
}

/** 各ブロックのジグザグ 1〜count の DCT 係数。ブロックは行優先、その中はジグザグ順に並べる */
export function lowCoefficients(plane: Float32Array, grid: Grid, count: number): Float64Array {
  const width = grid.columns * 8
  const out = new Float64Array(grid.columns * grid.rows * count)
  for (let k = 0; k < count; k++) {
    const basis = basisImage(k + 1)
    for (let block = 0; block < grid.columns * grid.rows; block++) {
      const origin = Math.floor(block / grid.columns) * 8 * width + (block % grid.columns) * 8
      let sum = 0
      for (let i = 0; i < 64; i++) sum += basis[i] * plane[origin + (i >> 3) * width + (i & 7)]
      out[block * count + k] = sum
    }
  }
  return out
}

/** `lowCoefficients` の転置。係数の差分から輝度の差分を作る */
export function planeFromCoefficients(values: Float64Array, grid: Grid, count: number): Float32Array {
  const width = grid.columns * 8
  const plane = new Float32Array(width * grid.rows * 8)
  for (let k = 0; k < count; k++) {
    const basis = basisImage(k + 1)
    for (let block = 0; block < grid.columns * grid.rows; block++) {
      const value = values[block * count + k]
      const origin = Math.floor(block / grid.columns) * 8 * width + (block % grid.columns) * 8
      for (let i = 0; i < 64; i++) plane[origin + (i >> 3) * width + (i & 7)] += value * basis[i]
    }
  }
  return plane
}
