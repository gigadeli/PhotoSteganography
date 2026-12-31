/** 完全に平坦な場所のコストを有限にするための下駄。最大コストは 1 / EPSILON になる */
const EPSILON = 1e-4

/**
 * HILL: 高域フィルターの反応が弱い(平坦な)場所ほど高いコストを付ける。
 * `cost = box15(1 / box3(|image * KB|))`。画像の端は複製する。
 *
 * 画素列 `pixels` の 1 チャネル分を計算し、画素順の配列で返す。
 */
export function hillCost(
  pixels: Uint8Array,
  width: number,
  height: number,
  channels: number,
  channel: number,
): Float32Array {
  const plane = new Float32Array(width * height)
  for (let y = 0; y < height; y++) {
    const up = Math.max(y - 1, 0) * width
    const row = y * width
    const down = Math.min(y + 1, height - 1) * width
    for (let x = 0; x < width; x++) {
      const left = Math.max(x - 1, 0)
      const right = Math.min(x + 1, width - 1)
      const at = (position: number) => pixels[position * channels + channel]
      const corners = at(up + left) + at(up + right) + at(down + left) + at(down + right)
      const edges = at(up + x) + at(down + x) + at(row + left) + at(row + right)
      plane[row + x] = Math.abs(2 * edges - corners - 4 * at(row + x))
    }
  }
  boxMean(plane, width, height, 1)
  for (let i = 0; i < plane.length; i++) plane[i] = 1 / (plane[i] + EPSILON)
  boxMean(plane, width, height, 7)
  return plane
}

/** 一辺 2 * radius + 1 の平均。その場で書き換える */
function boxMean(plane: Float32Array, width: number, height: number, radius: number): void {
  const size = 2 * radius + 1
  const line = new Float32Array(width)
  for (let y = 0; y < height; y++) {
    const row = y * width
    line.set(plane.subarray(row, row + width))
    let sum = 0
    for (let d = -radius; d <= radius; d++) sum += line[clamp(d, width)]
    for (let x = 0; x < width; x++) {
      plane[row + x] = sum / size
      sum += line[clamp(x + radius + 1, width)] - line[clamp(x - radius, width)]
    }
  }

  // 縦方向は、行ごとの和を持ってまとめて進める。上書き前の行を環状に残す
  const sums = new Float64Array(width)
  const history = Array.from({ length: size }, () => new Float32Array(width))
  const first = plane.slice(0, width)
  for (let d = -radius; d <= radius; d++) {
    const row = clamp(d, height) * width
    for (let x = 0; x < width; x++) sums[x] += plane[row + x]
  }
  for (let y = 0; y < height; y++) {
    const row = y * width
    const saved = history[y % size]
    saved.set(plane.subarray(row, row + width))
    for (let x = 0; x < width; x++) plane[row + x] = sums[x] / size
    if (y === height - 1) break
    const leaving = y - radius <= 0 ? first : history[(y - radius) % size]
    const entering = Math.min(y + radius + 1, height - 1)
    // 末尾の行を越えると、入ってくるのは最後の行の複製になる
    const source = entering > y ? plane.subarray(entering * width, (entering + 1) * width) : saved
    for (let x = 0; x < width; x++) sums[x] += source[x] - leaving[x]
  }
}

function clamp(value: number, length: number): number {
  return value < 0 ? 0 : value >= length ? length - 1 : value
}
