import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { COLUMNS, maxBodyBits, segments, stcEmbed, stcExtract } from '../src/core/stc.ts'

const bit = fc.integer({ min: 0, max: 1 })

function problem(maxElements: number) {
  return fc.integer({ min: 2, max: maxElements }).chain((n) =>
    fc.integer({ min: 1, max: Math.floor(n / 2) }).chain((m) =>
      fc.record({
        parity: fc.array(bit, { minLength: n, maxLength: n }),
        cost: fc.array(fc.integer({ min: 0, max: 50 }), { minLength: n, maxLength: n }),
        message: fc.array(bit, { minLength: m, maxLength: m }),
      }),
    ),
  )
}

function totalCost(change: ArrayLike<number>, cost: ArrayLike<number>): number {
  let sum = 0
  for (let i = 0; i < change.length; i++) if (change[i]) sum += cost[i]
  return sum
}

describe('STC', () => {
  it('列の表は設計書の式と一致し、すべて奇数で重複がない', () => {
    expect([...COLUMNS.slice(0, 4)]).toEqual([71, 93, 115, 73])
    expect(new Set(COLUMNS).size).toBe(32)
    expect(COLUMNS.every((c) => (c & 1) === 1 && c < 128)).toBe(true)
  })

  it('埋め込んだビットを取り出せる', () => {
    fc.assert(
      fc.property(problem(400), ({ parity, cost, message }) => {
        const x = Uint8Array.from(parity)
        const change = stcEmbed(x, Float32Array.from(cost), Uint8Array.from(message))
        const y = x.map((p, i) => p ^ change[i])
        expect([...stcExtract(y, message.length)]).toEqual(message)
      }),
      { numRuns: 500 },
    )
  })

  it('総コストが全探索の最小値と一致する', () => {
    fc.assert(
      fc.property(problem(12), ({ parity, cost, message }) => {
        const x = Uint8Array.from(parity)
        const change = stcEmbed(x, Float32Array.from(cost), Uint8Array.from(message))
        let best = Infinity
        for (let mask = 0; mask < 1 << x.length; mask++) {
          const candidate = x.map((_, i) => (mask >> i) & 1)
          const read = stcExtract(x.map((p, i) => p ^ candidate[i]), message.length)
          if (read.every((b, i) => b === message[i])) best = Math.min(best, totalCost(candidate, cost))
        }
        expect(totalCost(change, cost)).toBe(best)
      }),
      { numRuns: 150 },
    )
  })

  it('同じコストの解が複数あるときの選び方が、規則どおりの素朴な実装と一致する', () => {
    /** 状態ごとに経路をそのまま持つ。同点なら変更しない側、終端では小さい状態番号を選ぶ */
    const reference = (x: Uint8Array, cost: number[], message: number[]) => {
      let paths = new Map([[0, { cost: 0, change: [] as number[] }]])
      for (let i = 0; i < message.length; i++) {
        const start = Math.floor((i * x.length) / message.length)
        for (let e = start; e < Math.floor(((i + 1) * x.length) / message.length); e++) {
          const next: typeof paths = new Map()
          for (const change of [0, 1]) {
            for (const [state, path] of paths) {
              const to = (x[e] ^ change) === 1 ? state ^ COLUMNS[(e - start) & 31] : state
              const total = path.cost + change * cost[e]
              if (total < (next.get(to)?.cost ?? Infinity)) next.set(to, { cost: total, change: [...path.change, change] })
            }
          }
          paths = next
        }
        paths = new Map([...paths].filter(([s]) => (s & 1) === message[i]).map(([s, path]) => [s >> 1, path]))
      }
      return [...paths].sort(([a, p], [b, q]) => p.cost - q.cost || a - b)[0][1].change
    }
    fc.assert(
      fc.property(problem(60), ({ parity, cost, message }) => {
        const x = Uint8Array.from(parity)
        const coarse = cost.map((c) => c % 3)
        expect([...stcEmbed(x, Float32Array.from(coarse), Uint8Array.from(message))]).toEqual(reference(x, coarse, message))
      }),
      { numRuns: 300 },
    )
  })

  it('すでに合っているメッセージなら何も変えない', () => {
    const x = Uint8Array.from({ length: 300 }, (_, i) => (i * 7) % 3 & 1)
    const message = stcExtract(x, 100)
    expect(stcEmbed(x, new Float32Array(300).fill(1), message).some((c) => c === 1)).toBe(false)
  })

  it('上限まで詰めても、どのグループも幅が 2 以上になる', () => {
    fc.assert(
      fc.property(fc.integer({ min: 1024, max: 75_000_000 }), (elements) => {
        const parts = segments(elements, maxBodyBits(elements))
        let e = 0
        let b = 0
        for (const s of parts) {
          expect([s.elementStart, s.bitStart]).toEqual([e, b])
          expect(s.elementEnd - s.elementStart).toBeGreaterThanOrEqual(2 * (s.bitEnd - s.bitStart))
          expect(s.elementEnd - s.elementStart).toBeLessThanOrEqual(1_000_000)
          e = s.elementEnd
          b = s.bitEnd
        }
        expect([e, b]).toEqual([elements, maxBodyBits(elements)])
        expect(elements / 2 - maxBodyBits(elements)).toBeLessThan(80)
      }),
    )
    // 全体のレートだけを制限すると列幅 1 になる例(設計書 §6)
    expect(maxBodyBits(2_000_001)).toBeLessThan(1_000_000)
  })
})
