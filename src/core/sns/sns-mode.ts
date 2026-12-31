import { fromBits, toBits } from '../bytes.ts'
import type { StegoFile } from '../container.ts'
import type { Passphrase } from '../crypto.ts'
import { noData, StegoError } from '../errors.ts'
import { codedLength, convEncode, viterbi } from './conv.ts'
import { frameCapacity, frameLength, openFrame } from './frame.ts'
import { gridFor, lowCoefficients, planeFromCoefficients, resizePlane, type Grid } from './grid.ts'
import type { RgbaImage } from './image.ts'
import {
  gatherSoft,
  LOW_RESOLUTION,
  placement,
  quantizeShift,
  softValues,
  spread,
  STANDARD,
  type Placement,
  type Profile,
} from './qim.ts'

const PROFILES = [LOW_RESOLUTION, STANDARD]

/** 縮小で失われる分を補うために、埋め込みを繰り返す回数 */
const PASSES = 3

/** 長辺が正規格子より小さい画像では使えない */
export function snsGrid(image: { width: number; height: number }, profile: Profile): Grid | null {
  if (Math.max(image.width, image.height) < profile.longBlocks * 8) return null
  return gridFor(image.width, image.height, profile.longBlocks)
}

/** 格納できるコンテナの最大バイト数。使えない画像では負 */
export function snsCapacity(image: { width: number; height: number }, profile: Profile): number {
  const grid = snsGrid(image, profile)
  return grid === null ? -1 : frameCapacity(profile, grid)
}

/** Y = 0.299R + 0.587G + 0.114B(sRGB の符号値のまま) */
function luminance(data: RgbaImage['data']): Float32Array {
  const plane = new Float32Array(data.length / 4)
  for (let i = 0; i < plane.length; i++) {
    plane[i] = 0.299 * data[i * 4] + 0.587 * data[i * 4 + 1] + 0.114 * data[i * 4 + 2]
  }
  return plane
}

/** 透過を背景色と合成する。背景色がなく、透過した画素があれば拒否する */
export function flatten(image: RgbaImage, background?: readonly [number, number, number]): RgbaImage {
  const { data } = image
  let opaque = true
  for (let i = 3; i < data.length && opaque; i += 4) opaque = data[i] === 255
  if (opaque) return image
  if (background === undefined) {
    throw new StegoError('unsupported', '透過画像です。--background で背景色を指定すると、合成した画像に埋め込みます')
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

/** 明るさの両端を `margin` ずつ空け、白飛びや黒つぶれの画素にも変更の余地を作る */
export function addHeadroom(image: RgbaImage, margin: number): RgbaImage {
  if (margin === 0) return image
  const table = Uint8Array.from({ length: 256 }, (_, v) => Math.round(margin + (v * (255 - 2 * margin)) / 255))
  return { ...image, data: image.data.map((v, i) => ((i & 3) === 3 ? v : table[v])) }
}

/** 埋め込んだ内容の控え。変換後に同じものが読めるかを調べるのにも使う */
export interface Embedded {
  profile: Profile
  grid: Grid
  frame: Uint8Array
}

/** フレームを画像の低周波成分に埋め込む(§9.4) */
export function embedFrame(image: RgbaImage, { profile, grid, frame }: Embedded): RgbaImage {
  const { width, height, data } = image
  const [gridWidth, gridHeight] = [grid.columns * 8, grid.rows * 8]
  const place = placement(profile, grid)
  const bits = spread(convEncode(toBits(frame)), place)
  // 丸め誤差を溜めないよう、輝度の差分は実数のまま持ち、毎回元の画素に加え直す
  const delta = new Float32Array(width * height)
  const output = new Uint8Array(data)

  for (let pass = 0; pass < PASSES; pass++) {
    const plane = resizePlane(luminance(output), width, height, gridWidth, gridHeight)
    const values = lowCoefficients(plane, grid, profile.coefficients)
    const shift = quantizeShift(values, bits, place, profile.step)
    const small = planeFromCoefficients(shift, grid, profile.coefficients)
    const large = resizePlane(small, gridWidth, gridHeight, width, height)
    for (let i = 0; i < delta.length; i++) {
      delta[i] += large[i]
      for (let c = i * 4; c < i * 4 + 3; c++) {
        output[c] = Math.min(255, Math.max(0, Math.round(data[c] + delta[i])))
      }
    }
  }
  return { width, height, data: output }
}

export interface Candidate extends Embedded {
  /** 軟値の総量で正規化した一致度。1 に近いほど確からしい */
  score: number
  /** 要素ごとの軟値。誤り率の測定に使う */
  soft: Float64Array
  place: Placement
}

/** 2 プロファイル × 短辺 S-1, S, S+1 を復調し、確からしい順に返す(§9.6) */
export function demodulate(image: RgbaImage): Candidate[] {
  const { width, height } = image
  const luma = luminance(image.data)
  const candidates: Candidate[] = []
  for (const profile of PROFILES) {
    for (const offset of [0, -1, 1]) {
      const grid = gridFor(width, height, profile.longBlocks, offset)
      if (grid === null || frameCapacity(profile, grid) < 1) continue
      const plane = resizePlane(luma, width, height, grid.columns * 8, grid.rows * 8)
      const place = placement(profile, grid)
      const soft = softValues(lowCoefficients(plane, grid, profile.coefficients), place, profile.step)
      const length = frameLength(profile, grid) * 8
      const sums = gatherSoft(soft, place, codedLength(length))
      const { bits, score } = viterbi(sums, length)
      const total = sums.reduce((sum, v) => sum + Math.abs(v), 0)
      candidates.push({ profile, grid, place, soft, frame: fromBits(bits), score: score / (total || 1) })
    }
  }
  return candidates.sort((a, b) => b.score - a.score)
}

/**
 * 候補をすべて認証にかけ、成功したものだけを受理する。
 * 一致度は順番を決めるだけで、復元できるかどうかの判断には使わない。
 */
export async function openCandidates(
  candidates: Candidate[],
  passphrase: Passphrase,
  maxUnpacked?: number,
): Promise<StegoFile[]> {
  for (const { profile, grid, frame } of candidates) {
    const files = await openFrame(profile, grid, frame, passphrase, maxUnpacked)
    if (files !== null) return files
  }
  throw noData()
}
