/**
 * SNS モードのオーバーライド(§16.2)。画質と引き換えに、入る量を増やす。
 *
 * 輝度の低い周波数の係数 1 個に、符号の 1 ビットを直接書く。
 * フレームの長さと強さは、同じ画像に入れた既知の列(同期列)との一致度で見分ける。
 */
import { equal, fromBits, join, toBits, u16le } from '../bytes.ts'
import { publicKey, Stream } from '../crypto.ts'
import { shuffle } from '../layout.ts'
import { codedLength, convEncode, viterbi } from './conv.ts'
import { hasValidChecksum } from './frame.ts'
import { gridFor, lowCoefficients, planeFromCoefficients, resizePlane, type Grid } from './grid.ts'
import type { RgbaImage } from './image.ts'
import type { Measurement } from './simulate.ts'
import { luminance } from './sns-mode.ts'

export interface Density {
  id: number
  /** 長辺のブロック数。細かいほど多く入るが、縮小に弱い */
  longBlocks: number
  /** 長辺がこれより短い画像では使わない */
  minEdge: number
  /** 強さの段階(QIM の格子の周期)。弱いほうから試す */
  steps: number[]
}

/** 720px への縮小に耐えることを目指す */
export const COARSE: Density = { id: 1, longBlocks: 64, minEdge: 512, steps: [32, 48, 64] }
/** 1080px 以上への縮小に耐えることを目指す */
export const FINE: Density = { id: 2, longBlocks: 128, minEdge: 1024, steps: [32, 48, 64, 96] }
const DENSITIES = [FINE, COARSE]

/** フレームの全長の候補。512 バイトずつ独立に符号化する */
export const OVERRIDE_SIZES = [
  512, 1024, 1536, 2048, 3072, 4096, 5120, 6144, 7168, 8192, 10240, 12288, 14336, 16384, 18432, 20480, 22528, 24576, 26624,
  28672, 30720, 32768, 34816,
]
const BLOCK_BYTES = 512

/** ブロックあたりに使う係数(ジグザグ 1 から)の数の上限 */
const MAX_COEFFICIENTS = 35
/** 同期列の長さ。1 ブロックに 1 個、最も低い周波数に置く */
const SYNC = 512
/** 一致度がこれ以上なら、その長さと強さで読んでみる。無関係な画像では 0.15 を超えることもまずない */
const SYNC_THRESHOLD = 0.25

const PASSES = 3

const codeLength = (size: number) => (size / BLOCK_BYTES) * codedLength(BLOCK_BYTES * 8)

/** 使えない画像では null */
export function overrideGrid({ width, height }: { width: number; height: number }, density: Density): Grid | null {
  if (Math.max(width, height) < density.minEdge) return null
  const grid = gridFor(width, height, 0, density.longBlocks)
  return grid !== null && grid.columns * grid.rows >= SYNC * 2 ? grid : null
}

/** この格子に置けるフレームの長さ */
export function overrideSizes({ columns, rows }: Grid): number[] {
  return OVERRIDE_SIZES.filter((size) => codeLength(size) <= columns * rows * MAX_COEFFICIENTS - SYNC)
}

function encodeFrame(frame: Uint8Array): Uint8Array {
  const code = new Uint8Array(codeLength(frame.length))
  for (let at = 0, k = 0; at < frame.length; at += BLOCK_BYTES) {
    const part = convEncode(toBits(frame.subarray(at, at + BLOCK_BYTES)))
    code.set(part, k)
    k += part.length
  }
  return code
}

interface Sync {
  blocks: Uint32Array
  dither: Float64Array
}

const fields = (grid: Grid, density: Density) => [u16le(grid.columns), u16le(grid.rows), Uint8Array.of(density.id)]

function syncLayout(grid: Grid, density: Density): Sync {
  const stream = new Stream(publicKey('sns-override-sync', ...fields(grid, density)))
  const dither = Float64Array.from({ length: SYNC }, () => stream.next() / 4294967296)
  const blocks = Uint32Array.from({ length: grid.columns * grid.rows }, (_, i) => i)
  shuffle(blocks, stream)
  return { blocks: blocks.subarray(0, SYNC), dither }
}

/** フレームの長さごとに違う同期列 */
function syncBits(grid: Grid, density: Density, size: number): Uint8Array {
  const stream = new Stream(publicKey('sns-override-size', ...fields(grid, density), u16le(size)))
  return Uint8Array.from({ length: SYNC }, () => stream.next() & 1)
}

interface Body {
  /** ブロックあたりに使う係数の数 */
  coefficients: number
  /** 符号の i 番目(長さを超えた分は先頭に戻る)を置く要素。ブロック番号 * coefficients + ジグザグ順 */
  elements: Uint32Array
  dither: Float64Array
}

/** 符号が入る範囲で、縮小に強い低い周波数だけを使う */
function bodyLayout(grid: Grid, density: Density, size: number, sync: Sync): Body {
  const blocks = grid.columns * grid.rows
  const coefficients = Math.ceil((codeLength(size) + SYNC) / blocks)
  const stream = new Stream(publicKey('sns-override-layout', ...fields(grid, density), Uint8Array.of(coefficients)))
  const isSync = new Uint8Array(blocks)
  for (const block of sync.blocks) isSync[block] = 1
  const elements = new Uint32Array(blocks * coefficients - SYNC)
  let n = 0
  for (let e = 0; e < blocks * coefficients; e++) {
    if (e % coefficients === 0 && isSync[e / coefficients] === 1) continue
    elements[n++] = e
  }
  const dither = Float64Array.from({ length: n }, () => stream.next() / 4294967296)
  shuffle(elements, stream)
  return { coefficients, elements, dither }
}

/** 値を、`bit` の格子 `(dither + bit / 2 + k) * step` の最も近い点へ動かす差分 */
function shiftTo(value: number, dither: number, bit: number, step: number): number {
  const phase = value / step - dither - bit / 2
  return (Math.round(phase) - phase) * step
}

/** 軟値。正ならビット 0 */
const soften = (value: number, dither: number, step: number) => Math.cos(2 * Math.PI * (value / step - dither))

export interface OverrideEmbedded {
  density: Density
  grid: Grid
  step: number
  frame: Uint8Array
}

/** 明るさの両端を `margin` ずつ空け、白や黒の画素にも変更の余地を作る */
export function addHeadroom(image: RgbaImage, margin: number): RgbaImage {
  const table = Uint8Array.from({ length: 256 }, (_, v) => Math.round(margin + (v * (255 - 2 * margin)) / 255))
  return { ...image, data: image.data.map((v, i) => ((i & 3) === 3 ? v : table[v])) }
}

export function embedOverrideFrame(image: RgbaImage, { density, grid, step, frame }: OverrideEmbedded): RgbaImage {
  const { width, height, data } = image
  const [gridWidth, gridHeight] = [grid.columns * 8, grid.rows * 8]
  const sync = syncLayout(grid, density)
  const marks = syncBits(grid, density, frame.length)
  const { coefficients, elements, dither } = bodyLayout(grid, density, frame.length, sync)
  const code = encodeFrame(frame)
  // 丸め誤差を溜めないよう、差分は実数のまま持ち、毎回元の画素に加え直す
  const delta = new Float32Array(width * height)
  const output = new Uint8Array(data)

  for (let pass = 0; pass < PASSES; pass++) {
    const plane = resizePlane(luminance(output), width, height, gridWidth, gridHeight)
    const values = lowCoefficients(plane, grid, coefficients)
    const shift = new Float64Array(values.length)
    for (let i = 0; i < SYNC; i++) {
      const at = sync.blocks[i] * coefficients
      shift[at] = shiftTo(values[at], sync.dither[i], marks[i], step)
    }
    for (let i = 0, j = 0; i < elements.length; i++) {
      shift[elements[i]] = shiftTo(values[elements[i]], dither[i], code[j], step)
      if (++j === code.length) j = 0
    }
    const large = resizePlane(planeFromCoefficients(shift, grid, coefficients), gridWidth, gridHeight, width, height)
    for (let i = 0; i < delta.length; i++) {
      delta[i] += large[i]
      for (let c = i * 4; c < i * 4 + 3; c++) output[c] = Math.min(255, Math.max(0, Math.round(data[c] + delta[i])))
    }
  }
  return { width, height, data: output }
}

/** 1 つの格子に縮めた画像 */
class Reader {
  readonly density: Density
  readonly grid: Grid
  readonly #plane: Float32Array
  readonly #sync: Sync
  /** 同期列を置いた係数。本文の係数は、同期列が見つかったときだけ計算する */
  readonly #lowest: Float64Array
  #values: Float64Array | null = null

  constructor(luma: Float32Array, width: number, height: number, density: Density, grid: Grid) {
    this.density = density
    this.grid = grid
    this.#plane = resizePlane(luma, width, height, grid.columns * 8, grid.rows * 8)
    this.#lowest = lowCoefficients(this.#plane, grid, 1)
    this.#sync = syncLayout(grid, density)
  }

  /** 同期列との一致度の平均。最大 1、無関係なら 0 付近 */
  agreement(size: number, step: number): number {
    const marks = syncBits(this.grid, this.density, size)
    let sum = 0
    for (let i = 0; i < SYNC; i++) {
      const soft = soften(this.#lowest[this.#sync.blocks[i]], this.#sync.dither[i], step)
      sum += marks[i] === 1 ? -soft : soft
    }
    return sum / SYNC
  }

  soft(size: number, step: number): Float64Array {
    const { coefficients, elements, dither } = bodyLayout(this.grid, this.density, size, this.#sync)
    const values = (this.#values ??= lowCoefficients(this.#plane, this.grid, MAX_COEFFICIENTS))
    const out = new Float64Array(codeLength(size))
    for (let i = 0, j = 0; i < elements.length; i++) {
      const k = elements[i] % coefficients
      out[j] += soften(values[((elements[i] - k) / coefficients) * MAX_COEFFICIENTS + k], dither[i], step)
      if (++j === out.length) j = 0
    }
    return out
  }
}

/** 512 バイトずつ復号して返す */
function* decodeBlocks(soft: Float64Array): Generator<Uint8Array> {
  const length = codedLength(BLOCK_BYTES * 8)
  for (let at = 0; at < soft.length; at += length) {
    yield fromBits(viterbi(soft.subarray(at, at + length), BLOCK_BYTES * 8))
  }
}

/** 埋め込んだはずのフレームと一致するか。違うとわかった時点でやめる */
function matches(soft: Float64Array, frame: Uint8Array): boolean {
  let at = 0
  for (const block of decodeBlocks(soft)) {
    if (!equal(block, frame.subarray(at, at + BLOCK_BYTES))) return false
    at += BLOCK_BYTES
  }
  return true
}

/** 短辺の丸め方の違いを含めて、読む準備をする */
function* readers({ width, height, data }: RgbaImage, densities: Density[]): Generator<Reader> {
  const luma = luminance(data)
  for (const density of densities) {
    for (const offset of [0, -1, 1]) {
      const grid = gridFor(width, height, offset, density.longBlocks)
      if (grid !== null && grid.columns * grid.rows >= SYNC * 2) yield new Reader(luma, width, height, density, grid)
    }
  }
}

/** 同期列が見つかり、検査値の合うフレームを返す */
export function* demodulateOverride(image: RgbaImage): Generator<{ grid: Grid; frame: Uint8Array }> {
  for (const reader of readers(image, DENSITIES)) {
    const found = overrideSizes(reader.grid)
      .flatMap((size) => reader.density.steps.map((step) => ({ size, step, agreement: reader.agreement(size, step) })))
      .filter(({ agreement }) => agreement >= SYNC_THRESHOLD)
      .sort((a, b) => b.agreement - a.agreement)
    for (const { size, step } of found) {
      const frame = join([...decodeBlocks(reader.soft(size, step))])
      if (hasValidChecksum(frame)) yield { grid: reader.grid, frame }
    }
  }
}

/** 変換した後の画像から、同じフレームを読めるか */
export function measureOverride(image: RgbaImage, { density, grid, step, frame }: OverrideEmbedded): Measurement {
  for (const reader of readers(image, [density])) {
    if (reader.grid.columns !== grid.columns || reader.grid.rows !== grid.rows) continue
    const soft = reader.soft(frame.length, step)
    const code = encodeFrame(frame)
    let wrong = 0
    for (let i = 0; i < code.length; i++) if ((soft[i] < 0 ? 1 : 0) !== code[i]) wrong++
    // 抽出側と同じく、同期列が見つからなければ読めない
    const recovered = reader.agreement(frame.length, step) >= SYNC_THRESHOLD && matches(soft, frame)
    return { recovered, errorRate: wrong / code.length }
  }
  return { recovered: false, errorRate: 0.5 }
}
