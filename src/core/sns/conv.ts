/**
 * 畳み込み符号(K = 7、レート 1/2、生成多項式 171, 133 の 8 進)と、軟判定 Viterbi 復号。
 *
 * 7 ビットのレジスターは、新しい入力ビットを最上位に置く: `register = bit << 6 | state`。
 * 出力は `parity(register & 0o171)`、`parity(register & 0o133)` の順、次の状態は `register >> 1`。
 */
const STATES = 64
const TAIL = 6

function parity(value: number): number {
  let v = value
  v ^= v >> 4
  v ^= v >> 2
  v ^= v >> 1
  return v & 1
}

/** レジスターの値ごとの出力 2 ビット(先に出すほうが上位) */
const OUTPUT = Uint8Array.from({ length: 128 }, (_, r) => (parity(r & 0o171) << 1) | parity(r & 0o133))

export function codedLength(bits: number): number {
  return 2 * (bits + TAIL)
}

/** 初期状態 0 から符号化し、末尾に 0 を 6 ビット加えて状態を 0 に戻す */
export function convEncode(bits: Uint8Array): Uint8Array {
  const out = new Uint8Array(codedLength(bits.length))
  let state = 0
  for (let i = 0; i < bits.length + TAIL; i++) {
    const register = ((i < bits.length ? bits[i] : 0) << 6) | state
    out[i * 2] = OUTPUT[register] >> 1
    out[i * 2 + 1] = OUTPUT[register] & 1
    state = register >> 1
  }
  return out
}

export interface Decoded {
  bits: Uint8Array
  /** 復号した経路と軟値の一致度。候補を試す順番だけに使う */
  score: number
}

/** 軟値は、正なら符号ビット 0、負なら 1 を支持する */
export function viterbi(soft: Float64Array, bits: number): Decoded {
  const steps = bits + TAIL
  let metric = new Float64Array(STATES).fill(-Infinity)
  let next = new Float64Array(STATES)
  metric[0] = 0
  // 状態 s へ入る 2 つの経路は、追い出されるビット(直前の状態の最下位)だけが違う
  const back = new Uint8Array(steps * STATES)
  for (let i = 0; i < steps; i++) {
    const a = soft[i * 2]
    const b = soft[i * 2 + 1]
    const gain = [a + b, a - b, -a + b, -a - b]
    for (let s = 0; s < STATES; s++) {
      const register = s << 1
      const zero = metric[register & 63] + gain[OUTPUT[register]]
      const one = metric[(register & 63) | 1] + gain[OUTPUT[register | 1]]
      back[i * STATES + s] = one > zero ? 1 : 0
      next[s] = Math.max(zero, one)
    }
    const swap = metric
    metric = next
    next = swap
  }

  const out = new Uint8Array(bits)
  let state = 0
  for (let i = steps - 1; i >= 0; i--) {
    if (i < bits) out[i] = state >> 5
    state = ((state << 1) & 63) | back[i * STATES + state]
  }
  return { bits: out, score: metric[0] }
}
