/**
 * Syndrome-Trellis Codes(制約長 7)。§6 を参照。
 *
 * 要素の偶奇の列 y から、状態 s を使ってメッセージを読む:
 * 偶奇が 1 の要素で `s ^= COLUMNS[j]`、グループの終わりに `s & 1` を出力して `s >>= 1`。
 * 埋め込みは、この制約を満たす y のうち変更コストの総和が最小のものを Viterbi で求める。
 */
const STATES = 128
const HALF = STATES / 2
const WORDS = STATES / 32

export const COLUMNS = Uint8Array.from({ length: 32 }, (_, j) => 65 + 2 * ((11 * j + 3) % 32))

export const SEGMENT_ELEMENTS = 1_000_000

export interface Segment {
  elementStart: number
  elementEnd: number
  bitStart: number
  bitEnd: number
}

function segmentCount(elements: number): number {
  return Math.ceil(elements / SEGMENT_ELEMENTS)
}

/** すべてのグループの幅が 2 以上になる、本文ビット数の上限 */
export function maxBodyBits(elements: number): number {
  const count = segmentCount(elements)
  return count * Math.floor(elements / (2 * count))
}

export function segments(elements: number, bits: number): Segment[] {
  const count = segmentCount(elements)
  return Array.from({ length: count }, (_, t) => ({
    elementStart: Math.floor((t * elements) / count),
    elementEnd: Math.floor(((t + 1) * elements) / count),
    bitStart: Math.floor((t * bits) / count),
    bitEnd: Math.floor(((t + 1) * bits) / count),
  }))
}

/** 1 セグメントから `bits` ビットを取り出す。parity は 0/1 の列 */
export function stcExtract(parity: Uint8Array, bits: number): Uint8Array {
  const n = parity.length
  const message = new Uint8Array(bits)
  let state = 0
  let e = 0
  for (let i = 0; i < bits; i++) {
    const start = e
    const end = Math.floor(((i + 1) * n) / bits)
    for (; e < end; e++) if (parity[e] !== 0) state ^= COLUMNS[(e - start) & 31]
    message[i] = state & 1
    state >>= 1
  }
  return message
}

/**
 * 1 セグメントに埋め込む。偶奇を反転する要素を 1 とした列を返す。
 * 同じコストなら、変更しない側と小さい状態番号を選ぶ。
 */
export function stcEmbed(parity: Uint8Array, cost: Float32Array, message: Uint8Array): Uint8Array {
  const n = parity.length
  const bits = message.length
  const change = new Uint8Array(n)
  if (bits === 0) return change
  if (n < bits) throw new RangeError('STC: 要素数がビット数より少ない')

  // 各要素・各状態について「偶奇 1 の枝で来たか」を 1 ビットで残す
  const back = new Uint32Array(n * WORDS)
  let current = new Float64Array(STATES).fill(Infinity)
  let next = new Float64Array(STATES)
  current[0] = 0

  let e = 0
  for (let i = 0; i < bits; i++) {
    const start = e
    const end = Math.floor(((i + 1) * n) / bits)
    for (; e < end; e++) {
      const column = COLUMNS[(e - start) & 31]
      const wasOne = parity[e] === 1
      const zero = wasOne ? cost[e] : 0 // 偶奇を 0 にするコスト
      const one = wasOne ? 0 : cost[e] // 偶奇を 1 にするコスト
      for (let w = 0; w < WORDS; w++) {
        let word = 0
        for (let b = 0; b < 32; b++) {
          const state = (w << 5) | b
          const viaZero = current[state] + zero
          const viaOne = current[state ^ column] + one
          if (viaOne < viaZero || (wasOne && viaOne === viaZero)) {
            next[state] = viaOne
            word |= 1 << b
          } else {
            next[state] = viaZero
          }
        }
        back[e * WORDS + w] = word
      }
      const swap = current
      current = next
      next = swap
    }

    // 最下位ビットがメッセージに一致する状態だけを残し、1 つずらす
    let least = Infinity
    for (let s = 0; s < HALF; s++) {
      const value = current[(s << 1) | message[i]]
      current[s] = value
      if (value < least) least = value
    }
    // 長いセグメントで桁落ちしないよう最小値を引く(大小関係は変わらない)
    for (let s = 0; s < HALF; s++) current[s] -= least
    current.fill(Infinity, HALF)
  }

  let state = 0
  for (let s = 1; s < HALF; s++) if (current[s] < current[state]) state = s

  for (let i = bits - 1; i >= 0; i--) {
    const start = Math.floor((i * n) / bits)
    state = (state << 1) | message[i]
    for (e = Math.floor(((i + 1) * n) / bits) - 1; e >= start; e--) {
      const one = (back[e * WORDS + (state >> 5)] >>> (state & 31)) & 1
      change[e] = one ^ parity[e]
      if (one === 1) state ^= COLUMNS[(e - start) & 31]
    }
  }
  return change
}

/** セグメントの計算を引き受ける。並列に動かす環境では Worker に渡す */
export interface StcRunner {
  /** 同時に受け付ける数 */
  concurrency: number
  run(parity: Uint8Array, cost: Float32Array, message: Uint8Array): Promise<Uint8Array>
}

export const inlineStc: StcRunner = {
  concurrency: 1,
  run: async (parity, cost, message) => stcEmbed(parity, cost, message),
}
