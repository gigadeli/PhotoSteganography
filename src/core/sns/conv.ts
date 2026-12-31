/**
 * 畳み込み符号(K = 11、レート 1/2、生成多項式 2335, 3661 の 8 進)と、軟判定 Viterbi 復号。
 *
 * 11 ビットのレジスターは、新しい入力ビットを最上位に置く: `register = bit << 10 | state`。
 * 出力は `parity(register & 0o2335)`、`parity(register & 0o3661)` の順、次の状態は `register >> 1`。
 */
const STATES = 1024
const TAIL = 10

function parity(value: number): number {
  let v = value
  v ^= v >> 8
  v ^= v >> 4
  v ^= v >> 2
  v ^= v >> 1
  return v & 1
}

/** レジスターの値ごとの出力 2 ビット(先に出すほうが上位) */
const OUTPUT = Uint8Array.from({ length: STATES * 2 }, (_, r) => (parity(r & 0o2335) << 1) | parity(r & 0o3661))

export function codedLength(bits: number): number {
  return 2 * (bits + TAIL)
}

/** 初期状態 0 から符号化し、末尾に 0 を 10 ビット加えて状態を 0 に戻す */
export function convEncode(bits: Uint8Array): Uint8Array {
  const out = new Uint8Array(codedLength(bits.length))
  let state = 0
  for (let i = 0; i < bits.length + TAIL; i++) {
    const register = ((i < bits.length ? bits[i] : 0) << TAIL) | state
    out[i * 2] = OUTPUT[register] >> 1
    out[i * 2 + 1] = OUTPUT[register] & 1
    state = register >> 1
  }
  return out
}

/** 軟値は、正なら符号ビット 0、負なら 1 を支持する */
export function viterbi(soft: Float64Array, bits: number): Uint8Array {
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
      const zero = metric[register & (STATES - 1)] + gain[OUTPUT[register]]
      const one = metric[(register & (STATES - 1)) | 1] + gain[OUTPUT[register | 1]]
      back[i * STATES + s] = one > zero ? 1 : 0
      next[s] = one > zero ? one : zero
    }
    const swap = metric
    metric = next
    next = swap
  }

  const out = new Uint8Array(bits)
  let state = 0
  for (let i = steps - 1; i >= 0; i--) {
    if (i < bits) out[i] = state >> (TAIL - 1)
    state = ((state << 1) & (STATES - 1)) | back[i * STATES + state]
  }
  return out
}
