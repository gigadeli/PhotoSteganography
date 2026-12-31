import type { JpegComponent } from './codec.ts'

/**
 * UERD を参考にしたコスト: `q[k] / (D(b) + 0.25 * 周囲 8 ブロックの D の和)`。
 * `D(b)` はブロックの AC の `|係数| * q` の和。画像の外のブロックは、最も近い端のブロックで代える。
 *
 * 1 成分の各実ブロックについて分母の逆数を返す。q[k] を掛けるとコストになる。
 */
export function uerdScale({ coefficients, quant, columns, rows, stride }: JpegComponent): Float32Array {
  const energy = new Float64Array(columns * rows)
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < columns; x++) {
      const at = (y * stride + x) * 64
      let sum = 0
      for (let k = 1; k < 64; k++) sum += Math.abs(coefficients[at + k]) * quant[k]
      energy[y * columns + x] = sum
    }
  }

  const scale = new Float32Array(energy.length)
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < columns; x++) {
      let around = 0
      for (let dy = -1; dy <= 1; dy++) {
        const row = Math.min(rows - 1, Math.max(0, y + dy)) * columns
        for (let dx = -1; dx <= 1; dx++) around += energy[row + Math.min(columns - 1, Math.max(0, x + dx))]
      }
      const own = energy[y * columns + x]
      // active でないブロックは要素にならないので、値は使われない
      scale[y * columns + x] = 1 / (own + 0.25 * (around - own) || 1)
    }
  }
  return scale
}
