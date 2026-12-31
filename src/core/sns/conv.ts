/**
 * 畳み込み符号(K = 11、レート 1/2、生成多項式 2335, 3661 の 8 進)と、軟判定 Viterbi 復号。
 *
 * 11 ビットのレジスターは、新しい入力ビットを最上位に置く: `register = bit << 10 | state`。
 * 出力は `parity(register & 0o2335)`、`parity(register & 0o3661)` の順、次の状態は `register >> 1`。
 */
const STATES = 1024
const HALF = STATES / 2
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

/**
 * 軟値を整数にするときの倍率。整数にすると、分岐のない計算で約 2 倍速くなる。
 * 軟値は大きくても 3 で、4,107 段を足しても 32 ビットに収まる範囲で、丸めの影響が最も小さくなるようにする
 */
const SCALE = 16384
/** ありえない状態の点数。足し引きを続けても、32 ビットに収まり、正しい経路を上回ることもない */
const IMPOSSIBLE = -(2 ** 29)
/** s へ入る、追い出されるビットが 0 の経路の出力 */
const EVEN = Uint8Array.from({ length: HALF }, (_, s) => OUTPUT[s << 1])

/** 軟値は、正なら符号ビット 0、負なら 1 を支持する */
export function viterbi(soft: Float64Array, bits: number): Uint8Array {
  const steps = bits + TAIL
  let metric = new Int32Array(STATES).fill(IMPOSSIBLE)
  let next = new Int32Array(STATES)
  const gain = new Int32Array(4)
  metric[0] = 0
  // 状態 s へ入る 2 つの経路は、追い出されるビット(直前の状態の最下位)だけが違う。
  // 生成多項式の最上位と最下位はどちらも 1 なので、どちらかのビットが反転すると、出力 2 ビットもともに反転する。
  // これを使い、直前の状態を共有する s と s + HALF を一度に計算する
  const back = new Uint8Array(steps * STATES)
  for (let i = 0; i < steps; i++) {
    const a = Math.round(soft[i * 2] * SCALE)
    const b = Math.round(soft[i * 2 + 1] * SCALE)
    gain[0] = a + b
    gain[1] = a - b
    gain[2] = b - a
    gain[3] = -a - b
    const row = i * STATES
    for (let s = 0; s < HALF; s++) {
      const g = gain[EVEN[s]]
      const even = metric[s << 1]
      const odd = metric[(s << 1) | 1]
      // `excess` が正のときだけ、マスクがすべて 1 になる
      const low = (even + g) | 0
      const excess = (odd - g - low) | 0
      const mask = -excess >> 31
      next[s] = low + (excess & mask)
      back[row + s] = -mask
      const highLow = (even - g) | 0
      const highExcess = (odd + g - highLow) | 0
      const highMask = -highExcess >> 31
      next[s + HALF] = highLow + (highExcess & highMask)
      back[row + s + HALF] = -highMask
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
