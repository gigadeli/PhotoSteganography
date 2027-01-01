/**
 * 疎なパリティ検査で誤りを直す符号(LDPC)。長いほど強く、畳み込み符号より、通信路の限界に近い量を運べる。
 *
 * 符号語は「情報 k ビット | 検査 n - k ビット」。検査ビットは、直前の検査ビットと、決まった情報ビットの和で作る(IRA 構成)。
 */
import { publicKey, Stream } from '../crypto.ts'
import { u32le } from '../bytes.ts'
import { shuffle } from '../layout.ts'

/** 情報ビットのうち、先頭の 3 分の 1 は多くの検査に、残りは 3 つの検査に加わる */
const HEAVY_DEGREE = 11
const LIGHT_DEGREE = 3

/** 復号を繰り返す回数の上限 */
const ROUNDS = 80
/** この回数のあいだに、満たせない検査が 1% も減らなければあきらめる */
const PATIENCE = 8
/** 積が 1 に近づいて桁が足りなくなったら、積の代わりに最小値から伝言を求める */
const NEAR_ONE = 1 - 2 ** -20
const NEAR_ONE_MESSAGE = Math.log((1 + NEAR_ONE) / (1 - NEAR_ONE))
/** 伝言の上限。1 ビットだけの検査では、そのビットが必ず 0 なので、ここまで強くなる */
const MAX_MESSAGE = 1000
/** これより小さい符号は、同じビットが 1 つの検査に重ならないように配れないことがある */
const MIN_BITS = 256
const MAX_PASSES = 1000

export class Ldpc {
  readonly k: number
  readonly n: number
  /** 検査 i に加わる情報ビットは `members[starts[i]]` から `members[starts[i + 1] - 1]` まで */
  readonly #starts: Uint32Array
  readonly #members: Uint32Array

  constructor(k: number, n: number) {
    this.k = k
    this.n = n
    const checks = n - k
    if (k < MIN_BITS || checks < MIN_BITS) throw new RangeError('LDPC: 符号が短すぎる')
    const heavy = Math.floor(k / 3)
    const total = heavy * HEAVY_DEGREE + (k - heavy) * LIGHT_DEGREE
    const members = new Uint32Array(total)
    for (let bit = 0, e = 0; bit < k; bit++) {
      const degree = bit < heavy ? HEAVY_DEGREE : LIGHT_DEGREE
      for (let i = 0; i < degree; i++) members[e++] = bit
    }
    const stream = new Stream(publicKey('sns-ldpc', u32le(k), u32le(n)))
    shuffle(members, stream)
    const starts = Uint32Array.from({ length: checks + 1 }, (_, i) => Math.floor((i * total) / checks))
    // 同じ検査に同じビットが 2 回入ると打ち消し合うので、ほかの場所と入れ替える
    for (let clean = false, pass = 0; !clean; pass++) {
      if (pass === MAX_PASSES) throw new RangeError('LDPC: 検査にビットを配れない')
      clean = true
      for (let i = 0; i < checks; i++) {
        for (let e = starts[i] + 1; e < starts[i + 1]; e++) {
          if (members.indexOf(members[e], starts[i]) === e) continue
          const other = stream.uniform(total)
          const bit = members[e]
          members[e] = members[other]
          members[other] = bit
          clean = false
        }
      }
    }
    this.#starts = starts
    this.#members = members
  }

  encode(bits: Uint8Array): Uint8Array {
    const out = new Uint8Array(this.n)
    out.set(bits)
    let parity = 0
    for (let i = 0; i < this.n - this.k; i++) {
      for (let e = this.#starts[i]; e < this.#starts[i + 1]; e++) parity ^= bits[this.#members[e]]
      out[this.k + i] = parity
    }
    return out
  }

  /** 対数尤度比(正なら 0)から情報ビットを求める。すべての検査を満たせなければ null */
  decode(soft: Float32Array): Uint8Array | null {
    const { k, n } = this
    const starts = this.#starts
    const members = this.#members
    const checks = n - k
    const belief = soft.slice()
    // 検査から、情報ビットへの伝言と、自分と直前の検査ビットへの伝言
    const toInfo = new Float32Array(members.length)
    const toParity = new Float32Array(checks * 2)
    const widest = Math.ceil(members.length / checks) + 2
    const input = new Float64Array(widest)
    const tanh = new Float64Array(widest)
    const message = new Float64Array(widest)

    const failures: number[] = []
    for (let round = 0; round < ROUNDS; round++) {
      let failed = 0
      for (let i = 0; i < checks; i++) {
        const start = starts[i]
        const size = starts[i + 1] - start
        let current = belief[k + i] < 0 ? 1 : 0
        for (let j = 0; j < size; j++) {
          const value = belief[members[start + j]]
          if (value < 0) current ^= 1
          input[j] = value - toInfo[start + j]
        }
        input[size] = belief[k + i] - toParity[i * 2]
        const count = i > 0 ? size + 2 : size + 1
        if (i > 0) {
          if (belief[k + i - 1] < 0) current ^= 1
          input[size + 1] = belief[k + i - 1] - toParity[i * 2 + 1]
        }
        failed += current

        // 伝言は、自分以外の全員の tanh(x / 2) の積から決まる。全員の積を、自分の分で割って求める
        let product = 1
        let parity = 0
        let smallest = Infinity
        let second = Infinity
        for (let j = 0; j < count; j++) {
          const x = input[j]
          if (x < 0) parity ^= 1
          const size = Math.max(1e-6, x < 0 ? -x : x)
          if (size < smallest) {
            second = smallest
            smallest = size
          } else if (size < second) second = size
          const e = Math.exp(-size)
          tanh[j] = (1 - e) / (1 + e)
          product *= tanh[j]
        }
        for (let j = 0; j < count; j++) {
          const rest = product / tanh[j]
          const size =
            rest < NEAR_ONE
              ? Math.log((1 + rest) / (1 - rest))
              : Math.min(MAX_MESSAGE, Math.max(NEAR_ONE_MESSAGE, (Math.abs(input[j]) === smallest ? second : smallest) - 1))
          message[j] = (input[j] < 0 ? 1 : 0) === parity ? size : -size
        }

        for (let j = 0; j < size; j++) {
          toInfo[start + j] = message[j]
          belief[members[start + j]] = input[j] + message[j]
        }
        toParity[i * 2] = message[size]
        belief[k + i] = input[size] + message[size]
        if (i > 0) {
          toParity[i * 2 + 1] = message[size + 1]
          belief[k + i - 1] = input[size + 1] + message[size + 1]
        }
      }
      if (failed === 0 && this.#satisfied(belief)) return Uint8Array.from({ length: k }, (_, i) => (belief[i] < 0 ? 1 : 0))
      failures.push(failed)
      if (round >= PATIENCE && failed > failures[round - PATIENCE] * 0.99) return null
    }
    return null
  }

  #satisfied(belief: Float32Array): boolean {
    const { k, n } = this
    let parity = 0
    for (let i = 0; i < n - k; i++) {
      for (let e = this.#starts[i]; e < this.#starts[i + 1]; e++) if (belief[this.#members[e]] < 0) parity ^= 1
      if (parity !== (belief[k + i] < 0 ? 1 : 0)) return false
    }
    return true
  }
}
