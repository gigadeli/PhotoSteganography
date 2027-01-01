/**
 * 文脈混合による圧縮(§8.4)。直前の文字の並びから次のビットを予測し、外れた分だけを算術符号で書く。
 *
 * 予測の仕組みは、`PRIMER` の文章を先に読んでおく。短い文章では、これがないとほとんど縮まない。
 * 復元する側は、まったく同じ予測を再現しなければならないので、計算はすべて整数で行う。
 */
import { PRIMER } from './primer.ts'

/** これより長い内容は扱わない。処理に時間がかかるため */
export const MODEL_MAX_BYTES = 256 * 1024

/** 予測に使う文脈の数 */
const CONTEXTS = 11
/** 混合器の入力: 文脈ごとに 2 つ、過去の一致から 1 つ、定数 1 つ */
const INPUTS = CONTEXTS * 2 + 2
const MATCH_INPUT = CONTEXTS * 2
const BIAS_INPUT = MATCH_INPUT + 1
/** 文脈ごとの表の大きさ */
const SLOTS = 1 << 19
/** 3 つの混合器が選ぶ、重みの組の数 */
const SETS = [64, 256, 256]
const INITIAL_WEIGHT = 7000
const LEARNING_RATE = 3
const MATCH_TABLE = 1 << 16
const MIN_MATCH = 5
const MAX_MATCH = 400

/** ロジスティック関数。-2048〜2047 を、確率 1〜4095(12 ビット)に移す */
const SQUASH_POINTS = [
  1, 2, 3, 6, 10, 16, 27, 45, 73, 120, 194, 310, 488, 747, 1101, 1546, 2047, 2549, 2994, 3348, 3607, 3785, 3901, 3975, 4024, 4050, 4068,
  4079, 4085, 4089, 4092, 4093, 4094,
]
const SQUASH = Int16Array.from({ length: 4096 }, (_, i) => {
  const at = i >> 7
  const rest = i & 127
  return (SQUASH_POINTS[at] * (128 - rest) + SQUASH_POINTS[at + 1] * rest + 64) >> 7
})
/** `SQUASH` の逆 */
const STRETCH = new Int16Array(4096)
for (let i = 0, p = 0; p < 4096; p++) {
  while (i < 4095 && SQUASH[i] < p) i++
  STRETCH[p] = Math.min(2047, i - 2048)
}
/** その文脈を見た回数ごとの、確率を更新する幅(16 ビット) */
const RATES = Int32Array.from({ length: 128 }, (_, n) => Math.floor(65536 / (n + 1.35)))

const clamp = (value: number) => Math.max(-2048, Math.min(2047, value))
const hash = (a: number, b: number) => Math.imul(Math.imul(a ^ (a >>> 15), 0x2c1b3c6d) + b, 0x297a2d39)

/** UTF-8 の 1 文字(先頭のバイトほど上位)の種類 */
function kindOf(char: number): number {
  if (char < 128) {
    if (char >= 48 && char < 58) return 1
    if ((char | 32) >= 97 && (char | 32) <= 122) return 2
    return char === 32 || char === 10 ? 7 : 6
  }
  const lead = (char >>> 8) & 0xffff
  if (lead === 0xe383 || (lead === 0xe382 && (char & 255) >= 0xa1)) return 4
  if (lead === 0xe381 || lead === 0xe382) return 3
  if (lead === 0xe380 || lead === 0xefbc || lead === 0xefbd) return 6
  return lead >= 0xe4b8 ? 5 : 0
}

class Predictor {
  /** 次のビットが 1 である確率(1〜4095) */
  probability = 2048

  /** 文脈とビット位置ごとの、1 が出る確率(16 ビット)と、見た回数 */
  #chances: Uint16Array
  #counts: Uint8Array
  #weights: Int32Array[]
  /** これまでのバイト列と、直前の 5 バイトから次の位置を引く表 */
  #history: Uint8Array
  #length = 0
  #recent: Int32Array
  /** 一致している過去の位置と、その長さ。長さごとの当たる確率 */
  #matchAt = 0
  #matchLength = 0
  #matchChances: Uint16Array
  #expected = -1

  /** 読みかけの文字と、その前の 5 文字 */
  #char = 0
  #chars = [0, 0, 0, 0, 0]
  #kinds = 0
  #word = 0
  #last3 = 0
  /** 読みかけのバイト。先頭に 1 を付けてある */
  #partial = 1
  #bit = 0

  readonly #hashes = new Int32Array(CONTEXTS)
  readonly #slots = new Int32Array(CONTEXTS)
  readonly #inputs = new Int32Array(INPUTS)
  readonly #sets = new Int32Array(SETS.length)
  readonly #guesses = new Int32Array(SETS.length)

  /** `base` を渡すと、その続きから始める。`room` は、これから読むバイト数 */
  constructor(room: number, base?: Predictor) {
    if (base === undefined) {
      this.#chances = new Uint16Array(SLOTS * CONTEXTS).fill(32768)
      this.#counts = new Uint8Array(SLOTS * CONTEXTS)
      this.#weights = SETS.map((sets) => new Int32Array(sets * INPUTS).fill(INITIAL_WEIGHT))
      this.#history = new Uint8Array(room)
      this.#recent = new Int32Array(MATCH_TABLE).fill(-1)
      this.#matchChances = new Uint16Array(32).fill(48000)
    } else {
      this.#chances = base.#chances.slice()
      this.#counts = base.#counts.slice()
      this.#weights = base.#weights.map((weights) => weights.slice())
      this.#history = new Uint8Array(base.#length + room)
      this.#history.set(base.#history.subarray(0, base.#length))
      this.#length = base.#length
      this.#recent = base.#recent.slice()
      this.#matchAt = base.#matchAt
      this.#matchLength = base.#matchLength
      this.#matchChances = base.#matchChances.slice()
      this.#char = base.#char
      this.#chars = [...base.#chars]
      this.#kinds = base.#kinds
      this.#word = base.#word
      this.#last3 = base.#last3
    }
    this.#prepare()
    this.#predict()
  }

  /** 出たビットを教え、次のビットを予測する */
  update(bit: number): void {
    const inputs = this.#inputs
    for (let m = 0; m < SETS.length; m++) {
      const weights = this.#weights[m]
      const set = this.#sets[m]
      const error = ((bit << 12) - this.#guesses[m]) * LEARNING_RATE
      for (let i = 0; i < INPUTS; i++) weights[set + i] += (inputs[i] * error + 8192) >> 14
    }
    const goal = bit === 1 ? 65535 : 0
    for (let i = 0; i < CONTEXTS; i++) {
      const slot = this.#slots[i]
      const count = this.#counts[slot]
      this.#chances[slot] += ((goal - this.#chances[slot]) * RATES[count]) >> 16
      if (count < 127) this.#counts[slot] = count + 1
    }
    if (this.#expected >= 0) {
      const at = Math.min(31, this.#matchLength)
      const hit = this.#expected === bit
      this.#matchChances[at] += ((hit ? 65535 : 0) - this.#matchChances[at]) >> 6
      if (!hit) this.#matchLength = 0
    }
    this.#partial = (this.#partial << 1) | bit
    if (++this.#bit === 8) this.#endByte(this.#partial & 255)
    this.#predict()
  }

  #endByte(byte: number): void {
    this.#history[this.#length++] = byte
    this.#partial = 1
    this.#bit = 0
    if ((byte & 0xc0) === 0x80) this.#char = (this.#char << 8) | byte
    else {
      this.#kinds = ((this.#kinds << 3) | kindOf(this.#char)) & 0xfff
      this.#chars.unshift(this.#char)
      this.#chars.pop()
      this.#char = byte
    }
    if ((byte | 32) >= 97 && (byte | 32) <= 122) this.#word = Math.imul(this.#word + (byte | 32), 0x2f0b4c47)
    else if (byte < 128) this.#word = 0
    this.#last3 = ((this.#last3 << 8) | byte) & 0xffffff
    this.#findMatch()
    this.#prepare()
  }

  #findMatch(): void {
    const history = this.#history
    const length = this.#length
    if (this.#matchLength > 0) {
      this.#matchAt++
      this.#matchLength = Math.min(MAX_MATCH, this.#matchLength + 1)
    }
    if (length < MIN_MATCH) return
    let key = 0
    for (let i = 1; i <= MIN_MATCH; i++) key = Math.imul(key + history[length - i] + 1, 0x2f0b4c47)
    key = (key ^ (key >>> 15)) & (MATCH_TABLE - 1)
    const at = this.#recent[key]
    if (this.#matchLength === 0 && at >= 0) {
      let same = 0
      while (same < MAX_MATCH && same < at && history[at - 1 - same] === history[length - 1 - same]) same++
      if (same >= MIN_MATCH) {
        this.#matchLength = same
        this.#matchAt = at
      }
    }
    this.#recent[key] = length
  }

  /** 次の 1 バイトのあいだ変わらない、文脈のハッシュ値を求める */
  #prepare(): void {
    const hashes = this.#hashes
    let chain = this.#char
    hashes[0] = 0
    hashes[1] = hash(chain, 1)
    for (let i = 0; i < 5; i++) {
      chain = hash(chain, this.#chars[i])
      hashes[i + 2] = hash(chain, i + 2)
    }
    hashes[7] = hash(this.#word, this.#char + 7)
    hashes[8] = hash(this.#last3 & 0xffff, 8)
    hashes[9] = hash(this.#last3, 9)
    hashes[10] = hash(hash(this.#kinds, this.#char), 10)
  }

  #predict(): void {
    const inputs = this.#inputs
    const partial = this.#partial
    /** 見たことのある、最も長い文脈 */
    let longest = 0
    for (let i = 0; i < CONTEXTS; i++) {
      const mixed = Math.imul(this.#hashes[i] + Math.imul(partial, 0x3d4d51cb), 0x2545f491)
      const slot = ((mixed ^ (mixed >>> 15)) & (SLOTS - 1)) + i * SLOTS
      this.#slots[i] = slot
      const count = this.#counts[slot]
      if (count === 0) {
        inputs[i * 2] = 0
        inputs[i * 2 + 1] = 0
        continue
      }
      const chance = this.#chances[slot] >> 4
      inputs[i * 2] = STRETCH[chance]
      // 何度も見た文脈ほど、強く効かせる
      inputs[i * 2 + 1] = ((chance - 2048) * Math.min(count, 12)) >> 4
      if (i >= 1 && i <= 6) longest = i
    }

    this.#expected = -1
    inputs[MATCH_INPUT] = 0
    if (this.#matchLength > 0) {
      const next = this.#history[this.#matchAt] | 256
      if (next >> (8 - this.#bit) === partial) {
        this.#expected = (next >> (7 - this.#bit)) & 1
        const strength = STRETCH[this.#matchChances[Math.min(31, this.#matchLength)] >> 4]
        inputs[MATCH_INPUT] = this.#expected === 1 ? strength : -strength
      } else this.#matchLength = 0
    }
    inputs[BIAS_INPUT] = 256

    const position = this.#char < 128 ? 0 : this.#char < 256 ? 1 : this.#char < 65536 ? 2 : 3
    this.#sets[0] = (longest * 8 + Math.min(7, this.#matchLength >> 1)) * INPUTS
    this.#sets[1] = partial * INPUTS
    this.#sets[2] = ((this.#kinds & 63) * 4 + position) * INPUTS
    let total = 0
    for (let m = 0; m < SETS.length; m++) {
      const weights = this.#weights[m]
      const set = this.#sets[m]
      let sum = 0
      for (let i = 0; i < INPUTS; i++) sum += inputs[i] * weights[set + i]
      const guess = clamp(Math.floor(sum / 65536))
      this.#guesses[m] = SQUASH[guess + 2048]
      total += guess
    }
    this.probability = SQUASH[Math.floor(total / SETS.length) + 2048]
  }
}

let primed: Predictor | null = null

/** `PRIMER` を読み終えた状態から始める。最初の 1 回だけ、読むのに時間がかかる */
function start(room: number): Predictor {
  if (primed === null) {
    // 空行は文章の区切りなので、文章の始まりを表す 2 バイト(§8.4 の個数の欄)に置き換える
    const bytes = new TextEncoder().encode(`\0\0${PRIMER.replaceAll('\n\n', '\0\0')}`)
    primed = new Predictor(bytes.length)
    for (const byte of bytes) for (let i = 7; i >= 0; i--) primed.update((byte >> i) & 1)
  }
  return new Predictor(room, primed)
}

/** 区間 `[low, high]` を、確率 `probability / 4096` で 2 つに分ける点。ビットが 1 なら下側 */
const split = (low: number, high: number, probability: number) => low + Math.floor(((high - low) * probability) / 4096)

export function modelCompress(data: Uint8Array): Uint8Array {
  const predictor = start(data.length)
  const out: number[] = []
  let low = 0
  let high = 0xffffffff
  for (const byte of data) {
    for (let i = 7; i >= 0; i--) {
      const bit = (byte >> i) & 1
      const middle = split(low, high, predictor.probability)
      if (bit === 1) high = middle
      else low = middle + 1
      predictor.update(bit)
      while (low >>> 24 === high >>> 24) {
        out.push(high >>> 24)
        low = (low << 8) >>> 0
        high = ((high << 8) | 255) >>> 0
      }
    }
  }
  // 読む側は、足りない分を 0 とみなす。区間に入る、最も短い列で終える
  for (let size = 0; size <= 4; size++) {
    const unit = 2 ** (32 - size * 8)
    const value = Math.ceil(low / unit) * unit
    if (value > high) continue
    for (let i = 0; i < size; i++) out.push((value >>> (24 - i * 8)) & 255)
    break
  }
  while (out.at(-1) === 0) out.pop()
  return Uint8Array.from(out)
}

export function modelDecompress(data: Uint8Array, length: number): Uint8Array {
  const predictor = start(length)
  const out = new Uint8Array(length)
  let low = 0
  let high = 0xffffffff
  let at = 0
  let code = 0
  const shift = () => {
    code = ((code << 8) | (at < data.length ? data[at] : 0)) >>> 0
    at++
  }
  for (let i = 0; i < 4; i++) shift()
  for (let n = 0; n < length; n++) {
    let byte = 1
    while (byte < 256) {
      const middle = split(low, high, predictor.probability)
      const bit = code <= middle ? 1 : 0
      if (bit === 1) high = middle
      else low = middle + 1
      predictor.update(bit)
      byte = (byte << 1) | bit
      while (low >>> 24 === high >>> 24) {
        low = (low << 8) >>> 0
        high = ((high << 8) | 255) >>> 0
        shift()
      }
    }
    out[n] = byte & 255
  }
  return out
}
