/**
 * SNS モードのオーバーライド(§16.2)。画質と引き換えに、入る量を増やす。
 *
 * 輝度の低い周波数の係数 1 個に、LDPC 符号の 2 ビットを 4 通りの位置で書く。
 * フレームの長さと強さは、同じ画像に入れた既知の列(同期列)との一致度で見分ける。
 */
import { equal, fromBits, toBits, u16le } from '../bytes.ts'
import { publicKey, Stream } from '../crypto.ts'
import { shuffle } from '../layout.ts'
import { hasValidChecksum } from './frame.ts'
import { gridFor, lowCoefficients, planeFromCoefficients, resizePlane, type Grid } from './grid.ts'
import type { RgbaImage } from './image.ts'
import { Ldpc } from './ldpc.ts'
import type { Measurement } from './simulate.ts'
import { luminance } from './sns-mode.ts'

export interface Density {
  id: number
  /** 長辺のブロック数。細かいほど多く入るが、縮小に弱い */
  longBlocks: number
  /** 長辺がこれより短い画像では使わない */
  minEdge: number
  /** 符号に占める情報の割合の上限。高いほど多く入るが、雑音に弱い */
  maxRate: number
}

/** 720px への縮小に耐えることを目指す */
export const COARSE: Density = { id: 1, longBlocks: 64, minEdge: 512, maxRate: 0.55 }
/** 1080px 以上への縮小に耐えることを目指す */
export const FINE: Density = { id: 2, longBlocks: 128, minEdge: 1024, maxRate: 0.53 }
const DENSITIES = [FINE, COARSE]

/** 強さの段階(QIM の格子の周期)。弱いほうから試す */
export const OVERRIDE_STEPS = [24, 32, 40, 48, 64, 80, 96]

/** フレームの全長の候補。長さの欄が 16 ビットなので、64 KiB には届かない */
export const OVERRIDE_SIZES = [
  256, 512, 768, 1024, 1536, 2048, 3072, 4096, 5120, 6144, 7168,
  ...Array.from({ length: 28 }, (_, i) => 8192 + i * 2048),
]

/** これより少ないと、平らな部分の変更が再圧縮で消えやすい */
const MIN_COEFFICIENTS = 3
/** ブロックあたりに使う係数(ジグザグ 1 から)の数の上限 */
const MAX_COEFFICIENTS = 35
/** 余裕があれば、情報の割合がこれ以下になるまで係数を増やす。弱い変更を広く散らすほうが、画質の低下が小さい */
const TARGET_RATE = 0.33
/** 符号の長さは、情報のこの倍数まで。それより場所が余れば、同じ符号を繰り返し書く */
const MAX_EXPANSION = 4
/** 同期列の長さ。1 ブロックに 1 個、最も低い周波数に置く */
const SYNC = 512
/** 一致度がこれ以上なら、その長さと強さで読んでみる。無関係な画像では 0.15 を超えることもまずない */
const SYNC_THRESHOLD = 0.25
/** 1 つの格子で読んでみる候補の数。多くの候補に一致するように細工した画像で、時間を使いすぎないため */
const MAX_CANDIDATES = 4
/** 雑音の大きさを測るために、既知の値を書く要素の割合(何個に 1 個か) */
const PILOT_INTERVAL = 32

const PASSES = 3

/** 使えない画像では null */
export function overrideGrid({ width, height }: { width: number; height: number }, density: Density): Grid | null {
  if (Math.max(width, height) < density.minEdge) return null
  const grid = gridFor(width, height, 0, density.longBlocks)
  return grid !== null && grid.columns * grid.rows >= SYNC * 2 ? grid : null
}

/** ブロックあたり `coefficients` 個の係数を使うときの、既知の値と本文の要素の数 */
function elementCounts(grid: Grid, coefficients: number): { pilots: number; body: number } {
  const count = grid.columns * grid.rows * coefficients - SYNC
  const pilots = Math.floor(count / PILOT_INTERVAL)
  return { pilots, body: count - pilots }
}

/** この格子に置けるフレームの長さ */
export function overrideSizes(grid: Grid, density: Density): number[] {
  const bits = elementCounts(grid, MAX_COEFFICIENTS).body * 2
  return OVERRIDE_SIZES.filter((size) => size * 8 <= bits * density.maxRate)
}

const fields = (grid: Grid, density: Density) => [u16le(grid.columns), u16le(grid.rows), Uint8Array.of(density.id)]
const fraction = (stream: Stream) => stream.next() / 4294967296

interface Sync {
  blocks: Uint32Array
  dither: Float64Array
}

function syncLayout(grid: Grid, density: Density): Sync {
  const stream = new Stream(publicKey('sns-override2-sync', ...fields(grid, density)))
  const dither = Float64Array.from({ length: SYNC }, () => fraction(stream))
  const blocks = Uint32Array.from({ length: grid.columns * grid.rows }, (_, i) => i)
  shuffle(blocks, stream)
  return { blocks: blocks.subarray(0, SYNC), dither }
}

/** フレームの長さごとに違う同期列。値は格子の中の位置(0 か 0.5) */
function syncMarks(grid: Grid, density: Density, size: number): Float64Array {
  const stream = new Stream(publicKey('sns-override2-size', ...fields(grid, density), u16le(size)))
  return Float64Array.from({ length: SYNC }, () => (stream.next() & 1) / 2)
}

interface Body {
  /** ブロックあたりに使う係数の数 */
  coefficients: number
  /** 使う要素。ブロック番号 * coefficients + ジグザグ順。先頭の `pilots` 個には 0 を書く */
  elements: Uint32Array
  pilots: number
  dither: Float64Array
  code: Ldpc
}

/** 強さを選ぶあいだ、同じ配置を何度も使うので、最後に作ったものを取っておく */
let latest: { key: string; body: Body } | null = null

/** 縮小に強い低い周波数から、符号が十分に長くなるところまで使う */
function bodyLayout(grid: Grid, density: Density, size: number, sync: Sync): Body {
  const key = [grid.columns, grid.rows, density.id, size].join()
  if (latest?.key !== key) latest = { key, body: createBody(grid, density, size, sync) }
  return latest.body
}

function createBody(grid: Grid, density: Density, size: number, sync: Sync): Body {
  const blocks = grid.columns * grid.rows
  let coefficients = MIN_COEFFICIENTS
  while (coefficients < MAX_COEFFICIENTS && size * 8 > elementCounts(grid, coefficients).body * 2 * TARGET_RATE) coefficients++
  const { pilots, body } = elementCounts(grid, coefficients)
  const stream = new Stream(publicKey('sns-override2-layout', ...fields(grid, density), Uint8Array.of(coefficients)))
  const isSync = new Uint8Array(blocks)
  for (const block of sync.blocks) isSync[block] = 1
  const elements = new Uint32Array(pilots + body)
  let n = 0
  for (let e = 0; e < blocks * coefficients; e++) {
    if (e % coefficients === 0 && isSync[e / coefficients] === 1) continue
    elements[n++] = e
  }
  const dither = Float64Array.from({ length: n }, () => fraction(stream))
  shuffle(elements, stream)
  return { coefficients, elements, pilots, dither, code: new Ldpc(size * 8, Math.min(body * 2, size * 8 * MAX_EXPANSION)) }
}

/** 試す価値のある強さ。情報の割合が高い符号は、弱い段階では模擬変換に耐えないことが、測定からわかっている */
export function worthwhileSteps(grid: Grid, density: Density, size: number): number[] {
  const { code } = bodyLayout(grid, density, size, syncLayout(grid, density))
  const rate = code.k / code.n
  const weakest = rate <= 0.36 ? 24 : rate <= 0.45 || density === COARSE ? 32 : 48
  return OVERRIDE_STEPS.filter((step) => step >= weakest)
}

/** 埋め込みで変わる明るさの標準偏差。1 つの係数は、幅 `step` の中で一様に動く */
export function expectedChange(grid: Grid, density: Density, size: number, step: number): number {
  const { coefficients } = bodyLayout(grid, density, size, syncLayout(grid, density))
  return (step * Math.sqrt(coefficients / 12)) / 8
}

/** 2 ビットが表す位置。隣り合う位置の違いは 1 ビットだけにする */
const LEVELS = [0, 1, 3, 2]

/** 本文の `i` 番目の要素に載せる、符号の 2 ビットの番号。半周ずらして、離れたビットを組にする */
const codePositions = (i: number, { n }: Ldpc): [number, number] => [i % n, (i + n / 2) % n]

/** 本文の要素ごとの、格子の中の位置(0 以上 1 未満) */
function bodyMarks({ elements, pilots, code }: Body, word: Uint8Array): Float64Array {
  return Float64Array.from(elements, (_, i) => {
    if (i < pilots) return 0
    const [a, b] = codePositions(i - pilots, code)
    return LEVELS[(word[a] << 1) | word[b]] / 4
  })
}

/** 値を、格子 `(dither + mark + 整数) * step` の最も近い点へ動かす差分 */
function shiftTo(value: number, dither: number, mark: number, step: number): number {
  const phase = value / step - dither - mark
  return (Math.round(phase) - phase) * step
}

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
  const syncAt = syncMarks(grid, density, frame.length)
  const body = bodyLayout(grid, density, frame.length, sync)
  const { coefficients, elements, dither } = body
  const marks = bodyMarks(body, body.code.encode(toBits(frame)))
  // 丸め誤差を溜めないよう、差分は実数のまま持ち、毎回元の画素に加え直す
  const delta = new Float32Array(width * height)
  const output = new Uint8Array(data)

  for (let pass = 0; pass < PASSES; pass++) {
    const plane = resizePlane(luminance(output), width, height, gridWidth, gridHeight)
    const values = lowCoefficients(plane, grid, coefficients)
    const shift = new Float64Array(values.length)
    for (let i = 0; i < SYNC; i++) {
      const at = sync.blocks[i] * coefficients
      shift[at] = shiftTo(values[at], sync.dither[i], syncAt[i], step)
    }
    for (let i = 0; i < elements.length; i++) shift[elements[i]] = shiftTo(values[elements[i]], dither[i], marks[i], step)
    const large = resizePlane(planeFromCoefficients(shift, grid, coefficients), gridWidth, gridHeight, width, height)
    for (let i = 0; i < delta.length; i++) {
      delta[i] += large[i]
      for (let c = i * 4; c < i * 4 + 3; c++) output[c] = Math.min(255, Math.max(0, Math.round(data[c] + delta[i])))
    }
  }
  return { width, height, data: output }
}

/** これより大きな読み違いが、どの要素にもこの割合で混じるとみなす。1 つの外れ値を信じすぎないため */
const OUTLIERS = 0.02

/**
 * 要素の値(格子の中の位置)から、符号のビットごとの対数尤度比を求める。正なら 0。
 * 周波数ごとに違う雑音の大きさは、既知の値のずれと、4 通りの位置のどれかからのずれで測る。
 */
function likelihoods({ coefficients, elements, pilots, code }: Body, phases: Float64Array): Float32Array {
  const known = new Float64Array(coefficients)
  const knownCount = new Float64Array(coefficients)
  const real = new Float64Array(coefficients)
  const imaginary = new Float64Array(coefficients)
  const count = new Float64Array(coefficients)
  for (let i = 0; i < elements.length; i++) {
    const k = elements[i] % coefficients
    if (i < pilots) {
      known[k] += Math.cos(2 * Math.PI * phases[i])
      knownCount[k]++
    } else {
      real[k] += Math.cos(8 * Math.PI * phases[i])
      imaginary[k] += Math.sin(8 * Math.PI * phases[i])
      count[k]++
    }
  }
  // 位置のずれが分散 v の正規分布なら、cos(2πmx) の平均は exp(-2π²m²v) になる
  const variance = Float64Array.from({ length: coefficients }, (_, k) => {
    const fine = Math.hypot(real[k], imaginary[k]) / Math.max(1, count[k])
    const coarse = known[k] / Math.max(1, knownCount[k])
    const v = fine > 0.15 ? -Math.log(fine) / 16 : -Math.log(Math.max(0.02, coarse))
    return Math.max(1e-5, v / (2 * Math.PI ** 2))
  })

  const out = new Float32Array(code.n)
  const weight = new Float64Array(4)
  for (let i = pilots; i < elements.length; i++) {
    const v = variance[elements[i] % coefficients]
    const floor = OUTLIERS * Math.sqrt(2 * Math.PI * v)
    for (let level = 0; level < 4; level++) {
      let distance = phases[i] - level / 4
      distance -= Math.round(distance)
      weight[level] = Math.exp((-distance * distance) / (2 * v)) + floor
    }
    const [a, b] = codePositions(i - pilots, code)
    out[a] += Math.log((weight[0] + weight[1]) / (weight[2] + weight[3]))
    out[b] += Math.log((weight[0] + weight[3]) / (weight[1] + weight[2]))
  }
  return out
}

/** 1 つの格子に縮めた画像 */
class Reader {
  readonly density: Density
  readonly grid: Grid
  readonly #plane: Float32Array
  readonly #sync: Sync
  /** 同期列を置いた係数。本文の係数は、同期列が見つかったときだけ計算する */
  readonly #lowest: Float64Array

  constructor(luma: Float32Array, width: number, height: number, density: Density, grid: Grid) {
    this.density = density
    this.grid = grid
    this.#plane = resizePlane(luma, width, height, grid.columns * 8, grid.rows * 8)
    this.#lowest = lowCoefficients(this.#plane, grid, 1)
    this.#sync = syncLayout(grid, density)
  }

  /** 同期列との一致度の平均。最大 1、無関係なら 0 付近 */
  agreement(size: number, step: number): number {
    const marks = syncMarks(this.grid, this.density, size)
    let sum = 0
    for (let i = 0; i < SYNC; i++) {
      sum += Math.cos(2 * Math.PI * (this.#lowest[this.#sync.blocks[i]] / step - this.#sync.dither[i] - marks[i]))
    }
    return sum / SYNC
  }

  read(size: number, step: number): { code: Ldpc; soft: Float32Array } {
    const body = bodyLayout(this.grid, this.density, size, this.#sync)
    const values = lowCoefficients(this.#plane, this.grid, body.coefficients)
    const phases = Float64Array.from(body.elements, (element, i) => values[element] / step - body.dither[i])
    return { code: body.code, soft: likelihoods(body, phases) }
  }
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
    const found = overrideSizes(reader.grid, reader.density)
      .flatMap((size) => OVERRIDE_STEPS.map((step) => ({ size, step, agreement: reader.agreement(size, step) })))
      .filter(({ agreement }) => agreement >= SYNC_THRESHOLD)
      .sort((a, b) => b.agreement - a.agreement)
      .slice(0, MAX_CANDIDATES)
    for (const { size, step } of found) {
      const { code, soft } = reader.read(size, step)
      const bits = code.decode(soft)
      if (bits === null) continue
      const frame = fromBits(bits)
      if (hasValidChecksum(frame)) yield { grid: reader.grid, frame }
    }
  }
}

/** 符号化率が、軟値の運ぶ情報のこの割合を超えると、まず復号できない(白色雑音での測定) */
const MAX_EFFICIENCY = 0.95

/** 正解を知っている立場で、軟値が運んでいる情報の割合を見積もる */
function informationRate(soft: Float32Array, word: Uint8Array): number {
  let lost = 0
  for (let i = 0; i < soft.length; i++) lost += Math.log2(1 + Math.exp(word[i] === 1 ? soft[i] : -soft[i]))
  return 1 - lost / soft.length
}

/** 変換した後の画像から、同じフレームを読めるか */
export function measureOverride(image: RgbaImage, { density, grid, step, frame }: OverrideEmbedded): Measurement {
  for (const reader of readers(image, [density])) {
    if (reader.grid.columns !== grid.columns || reader.grid.rows !== grid.rows) continue
    const { code, soft } = reader.read(frame.length, step)
    const word = code.encode(toBits(frame))
    let wrong = 0
    for (let i = 0; i < word.length; i++) if ((soft[i] < 0 ? 1 : 0) !== word[i]) wrong++
    const errorRate = wrong / word.length
    // 抽出側と同じく、同期列が見つからなければ読めない。見込みのない復号は省く
    const hopeless = reader.agreement(frame.length, step) < SYNC_THRESHOLD || informationRate(soft, word) * MAX_EFFICIENCY < code.k / code.n
    const bits = hopeless ? null : code.decode(soft)
    return { recovered: bits !== null && equal(fromBits(bits), frame), errorRate }
  }
  return { recovered: false, errorRate: 0.5 }
}
