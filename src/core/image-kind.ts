/**
 * 画像の種類を、画素の性質から見分ける。
 *
 * 誰がどう描いたかではなく、埋め込みに関わる性質(平坦さ、輪郭の鋭さ、色数、白と黒の偏り)で分ける。
 * 塗り込まれた絵は写真と性質が変わらないので、`photo` になる。
 * 種類は埋め込む側だけが使い、取り出す側は知る必要がない。判定が外れても取り出せる。
 */

export type ImageKind = 'photo' | 'illustration' | 'line-art'

export interface ImageTraits {
  /** 上下左右との差がほとんどない画素の割合 */
  flat: number
  /** 平坦でない画素のうち、差の大きい(鋭い輪郭の)ものの割合 */
  sharp: number
  /** 色味のない画素の割合 */
  gray: number
  /** 白か黒に張り付いていて、明るさを両方向には動かせない画素の割合 */
  clipped: number
  /** 画素の 9 割を占める色の数(各 5 ビットに丸めて数える) */
  colors: number
}

interface Pixels {
  width: number
  height: number
  /** R,G,B,A の順 */
  data: ArrayLike<number>
}

/** 調べる画素の数の目安。大きな画像は間引く */
const SAMPLES = 1_000_000

export function measureTraits({ width, height, data }: Pixels): ImageTraits {
  const step = Math.max(1, Math.floor(Math.sqrt((width * height) / SAMPLES)))
  const histogram = new Uint32Array(1 << 15)
  const stride = width * 4
  let count = 0
  let flat = 0
  let sharp = 0
  let gray = 0
  let clipped = 0
  for (let row = 0; row < height; row += step) {
    for (let column = 0; column < width; column += step) {
      // 網点のような周期のある模様と重ならないよう、区画の中で調べる位置を毎回ずらす
      const jitter = Math.imul(row * 31 + column + 1, 0x9e3779b1) >>> 0
      const y = Math.min(height - 1, row + ((jitter >>> 8) % step))
      const x = Math.min(width - 1, column + ((jitter >>> 20) % step))
      const at = y * stride + x * 4
      const left = x > 0 ? at - 4 : at
      const right = x < width - 1 ? at + 4 : at
      const up = y > 0 ? at - stride : at
      const down = y < height - 1 ? at + stride : at
      let range = 0
      for (let c = 0; c < 3; c++) {
        const [a, b, d, e, f] = [data[at + c], data[left + c], data[right + c], data[up + c], data[down + c]]
        range = Math.max(range, Math.max(a, b, d, e, f) - Math.min(a, b, d, e, f))
      }
      const [r, g, b] = [data[at], data[at + 1], data[at + 2]]
      const luma = 0.299 * r + 0.587 * g + 0.114 * b
      count++
      if (range <= 3) flat++
      else if (range > 40) sharp++
      if (Math.max(r, g, b) - Math.min(r, g, b) <= 16) gray++
      if (luma < 12 || luma > 243) clipped++
      histogram[((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3)]++
    }
  }

  let colors = 0
  let covered = 0
  for (const amount of histogram.filter((v) => v > 0).sort().reverse()) {
    if (covered >= 0.9 * count) break
    covered += amount
    colors++
  }
  return {
    flat: flat / count,
    sharp: sharp / Math.max(1, count - flat),
    gray: gray / count,
    clipped: clipped / count,
    colors,
  }
}

/** しきい値は、写真・イラスト・線画の実画像を測って決めた(設計書 §4.1) */
export function classify({ flat, sharp, gray, clipped, colors }: ImageTraits): ImageKind {
  if (gray >= 0.95 && clipped >= 0.8) return 'line-art'
  // 色数は、白黒の写真では色味がないだけで少なくなるので、手がかりにしない
  const few = colors <= 150 && gray < 0.95
  if (flat >= 0.6 && (sharp >= 0.15 || (sharp >= 0.1 && few))) return 'illustration'
  return 'photo'
}

/**
 * SNS モードで、白と黒の端から空けておく明るさの幅。0 なら何もしない。
 * 端に張り付いた画素は動かせず、変更が打ち切られて復元できなくなる。
 */
export function headroomFor(kind: ImageKind, { clipped }: ImageTraits): number {
  if (kind === 'line-art') return 12
  // 写真は白飛びや黒つぶれが多少あっても復元できたので、大半を占める場合に限る
  return clipped >= (kind === 'illustration' ? 0.15 : 0.5) ? 8 : 0
}
