import { describe, expect, it } from 'vitest'
import { Ldpc } from '../src/core/sns/ldpc.ts'
import { rng } from './helpers.ts'

/** 白色雑音を加えた符号語の対数尤度比 */
function noisy(word: Uint8Array, sigma: number, random: () => number): Float32Array {
  const normal = () => Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random())
  return Float32Array.from(word, (bit) => (2 * ((bit === 1 ? -1 : 1) + sigma * normal())) / sigma ** 2)
}

const randomBits = (length: number, random: () => number) => Uint8Array.from({ length }, () => (random() < 0.5 ? 0 : 1))

describe('LDPC 符号', () => {
  it('検査のほうがずっと多い、割合の低い符号でも、値が壊れずに復号できる', () => {
    const random = rng(3)
    const code = new Ldpc(2048, 16_384)
    const bits = randomBits(code.k, random)
    const word = code.encode(bits)
    for (const sigma of [0.3, 1, 1.5]) expect(code.decode(noisy(word, sigma, random))).toEqual(bits)
    expect(() => new Ldpc(3, 13)).toThrow(RangeError)
  })

  it('情報ビットが先頭にそのまま入り、雑音が小さければ復号できる', () => {
    const random = rng(1)
    for (const [k, n] of [[2048, 3500], [8192, 24_000], [30_000, 50_000]]) {
      const code = new Ldpc(k, n)
      const bits = randomBits(k, random)
      const word = code.encode(bits)
      expect(word).toHaveLength(n)
      expect(word.slice(0, k)).toEqual(bits)
      expect(code.decode(noisy(word, 0.3, random))).toEqual(bits)
    }
  })

  it('1 割以上のビットを読み違えても直せる。直せないときは null を返す', () => {
    const random = rng(2)
    const code = new Ldpc(20_000, 40_000)
    const bits = randomBits(code.k, random)
    const word = code.encode(bits)
    // 理論上の限界は σ = 0.979(読み違い 15%)
    const soft = noisy(word, 0.88, random)
    expect(soft.filter((value, i) => value < 0 !== (word[i] === 1)).length / word.length).toBeGreaterThan(0.1)
    expect(code.decode(soft)).toEqual(bits)
    expect(code.decode(noisy(word, 1.2, random))).toBeNull()
    expect(code.decode(Float32Array.from({ length: code.n }, () => random() - 0.5))).toBeNull()
  })
})
