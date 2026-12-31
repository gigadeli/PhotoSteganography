import sharp from 'sharp'
import { Worker } from 'node:worker_threads'
import { describe, expect, it, vi } from 'vitest'
import { NodeStcPool } from '../src/cli/stc-pool.ts'
import { fromBits, toBits, u32le, concat } from '../src/core/bytes.ts'
import { packContainer } from '../src/core/container.ts'
import { associatedData, fileKeys, seal } from '../src/core/crypto.ts'
import { embedElements, extractElements } from '../src/core/file-mode.ts'
import { HEADER_ELEMENTS, keyedPositions, saltPositions } from '../src/core/layout.ts'
import { capacity, embed, extract } from '../src/core/stego.ts'
import { stcEmbed, maxBodyBits, segments } from '../src/core/stc.ts'
import { decodePixels, encodePng, parsePng } from '../src/core/png/codec.ts'
import { failure, randomData, samplePng, scene } from './helpers.ts'

const post = Worker.prototype.postMessage
const passphrase = '正しい馬 battery staple'
/** 名前 1 B のファイル 1 個のコンテナで、データ以外に使うバイト数 */
const OVERHEAD = 9

function elements(n: number, seed = 1) {
  return { format: 1, width: n, height: 1, parity: randomData(n, seed).map((v) => v & 1) }
}

/** ランダムなデータは縮まないので、格納サイズを 1 バイト単位で決められる */
const exact = (stored: number) => [{ name: 'a', data: randomData(stored - OVERHEAD, 3) }]

describe('ファイルモード(要素列)', () => {
  const costs = (n: number) => Float32Array.from(randomData(n, 9), (v) => v + 1)
  const flip = (parity: Uint8Array, change: Uint8Array) => parity.map((p, i) => p ^ change[i])

  it.each([4096, 4097, 5000])('n = %i で上限まで入る', async (n) => {
    const e = elements(n)
    const files = exact(Math.floor(maxBodyBits(n - 3072) / 8) - 16)
    const change = await embedElements(e, costs(n), packContainer(files), null, randomData(16))
    expect(await extractElements({ ...e, parity: flip(e.parity, change) }, null)).toEqual(files)
  })

  it('n = 4,095 は「データなし」と同じ扱いにする', async () => {
    expect(await failure(() => extractElements(elements(4095), null))).toBe('no-data')
  })

  it.each([999_999, 1_000_000, 1_000_001, 2_000_001])('本文の要素数 B = %i(セグメント境界)', async (b) => {
    const n = b + 3072
    const e = elements(n)
    const files = exact(Math.floor(maxBodyBits(b) / 8) - 16)
    const change = await embedElements(e, costs(n), packContainer(files), null, randomData(16))
    expect(await extractElements({ ...e, parity: flip(e.parity, change) }, null)).toEqual(files)
  })

  it('Worker で並列に計算しても、結果は変わらない', async () => {
    const n = 2_500_000
    const e = elements(n)
    const packed = packContainer(exact(30_000))
    const pool = new NodeStcPool()
    try {
      const alone = await embedElements(e, costs(n), packed, null, randomData(16))
      expect(await embedElements(e, costs(n), packed, null, randomData(16), pool)).toEqual(alone)
    } finally {
      await pool.close()
    }
  })

  it('待機中に終了した Worker は、次の計算に使わない', async () => {
    const started: Worker[] = []
    const on = vi.spyOn(Worker.prototype, 'postMessage').mockImplementation(function (this: Worker, ...args) {
      started.push(this)
      return post.apply(this, args as [unknown])
    })
    const pool = new NodeStcPool()
    try {
      const run = () => pool.run(new Uint8Array(200), new Float32Array(200).fill(1), new Uint8Array(50))
      const first = await run()
      await started[0].terminate()
      expect(await run()).toEqual(first)
      expect(started[1]).not.toBe(started[0])
    } finally {
      on.mockRestore()
      await pool.close()
    }
  })

  it('計算の途中で Worker を止めると、待っている側に失敗が伝わる', async () => {
    const pool = new NodeStcPool()
    const run = pool.run(new Uint8Array(500_000), new Float32Array(500_000).fill(1), new Uint8Array(200_000))
    const outcome = expect(run).rejects.toThrow('途中で終了')
    await pool.close()
    await outcome
    await expect(pool.run(new Uint8Array(2), new Float32Array(2), new Uint8Array(1))).rejects.toThrow('終了しています')
  })

  /** 正しい鍵で認証された、任意の内容のヘッダと本文を作る */
  async function forge(header: Uint8Array, body: Uint8Array, bindHeader = true) {
    const n = 20000
    const e = elements(n)
    const salt = randomData(16)
    const keys = await fileKeys(null, salt)
    const aad = associatedData(1, n, salt)
    const sealedHeader = seal(keys.headerKey, keys.headerNonce, aad, header)
    const sealedBody = seal(keys.bodyKey, keys.bodyNonce, bindHeader ? concat(aad, sealedHeader) : aad, body)
    const publicPositions = saltPositions(1, n, 1, n)
    const keyed = keyedPositions(keys.permutationKey, publicPositions, n)
    const parity = e.parity.slice()
    const place = (at: Uint32Array, bits: Uint8Array) => {
      const change = stcEmbed(Uint8Array.from(at, (p) => parity[p]), new Float32Array(at.length).fill(1), bits)
      at.forEach((p, i) => (parity[p] ^= change[i]))
    }
    place(publicPositions, toBits(salt))
    place(keyed.subarray(0, HEADER_ELEMENTS), toBits(sealedHeader))
    const [segment] = segments(n - 3072, sealedBody.length * 8)
    place(keyed.subarray(HEADER_ELEMENTS + segment.elementStart), toBits(sealedBody))
    return { ...e, parity }
  }
  const { stored } = packContainer(exact(50))
  const header = (over: Partial<Record<'version' | 'flags' | 'profile' | 'r1' | 'sealed' | 'plain' | 'r2', number>> = {}) =>
    concat(
      Uint8Array.of(over.version ?? 1, over.flags ?? 0, over.profile ?? 1, over.r1 ?? 0),
      u32le(over.sealed ?? 66),
      u32le(over.plain ?? 50),
      u32le(over.r2 ?? 0),
    )

  it('認証済みでも、未知の値、予約領域、矛盾する長さを拒否する', async () => {
    expect(await extractElements(await forge(header(), stored), null)).toHaveLength(1)
    const bad = [
      { version: 2 }, { flags: 2 }, { flags: 1 }, { profile: 2 }, { r1: 1 }, { r2: 1 },
      { sealed: 0 }, { sealed: 15 }, { sealed: 67, plain: 51 }, { sealed: 0xffffffff }, { plain: 49 }, { plain: 51 },
    ]
    for (const over of bad) {
      const forged = await forge(header(over), stored)
      expect(await failure(() => extractElements(forged, null)), JSON.stringify(over)).toBe('no-data')
    }
  })

  it('本文は、暗号化ヘッダを関連データに含めて認証する', async () => {
    expect(await failure(async () => extractElements(await forge(header(), stored, false), null))).toBe('no-data')
  })

  it('展開後の長さの上限は、本文を読む前に区別して知らせる', async () => {
    const forged = await forge(header({ flags: 1, plain: 0xffffffff }), stored)
    expect(await failure(() => extractElements(forged, null))).toBe('limit')
  })

  it('別の画像のヘッダと本文を組み合わせられない', async () => {
    const n = 20000
    const e = elements(n)
    const make = async (size: number) => {
      const salt = randomData(16, 77)
      return flip(e.parity, await embedElements(e, costs(n), packContainer([{ name: 'a', data: randomData(size) }]), null, salt))
    }
    const [one, two] = [await make(40), await make(41)]
    const keys = await fileKeys(null, randomData(16, 77))
    const keyed = keyedPositions(keys.permutationKey, saltPositions(1, n, 1, n), n)
    const mixed = one.slice()
    for (const p of keyed.subarray(0, HEADER_ELEMENTS)) mixed[p] = two[p]
    expect(await failure(() => extractElements({ ...e, parity: one }, null))).toBeUndefined()
    expect(await failure(() => extractElements({ ...e, parity: mixed }, null))).toBe('no-data')
  })
})

describe('ファイルモード(PNG)', () => {
  it.each([3, 4] as const)('%i チャネルで往復する', async (channels) => {
    const image = samplePng(160, 120, { channels })
    const files = [
      { name: '日本語 📷.txt', data: new TextEncoder().encode('こんにちは'.repeat(30)) },
      { name: 'empty', data: new Uint8Array(0) },
      { name: 'one', data: Uint8Array.of(255) },
      { name: 'one', data: randomData(300) },
    ]
    const result = await embed(image, files, { passphrase })
    expect(await extract(result.image, { passphrase })).toEqual(files)
    // salt を毎回作り直すので、同じ入力でも同じ出力にならない
    expect((await embed(image, files, { passphrase })).image).not.toEqual(result.image)
  })

  it('上限ちょうどは入り、1 バイト超えると容量不足になる', async () => {
    for (const [width, height] of [[1366, 1], [37, 37], [100, 80]]) {
      const image = samplePng(width, height)
      const limit = capacity(image).capacity
      expect(limit, `${width}×${height}`).toBeGreaterThan(OVERHEAD)
      const files = exact(limit)
      expect(await extract((await embed(image, files, { passphrase: null })).image, { passphrase: null })).toEqual(files)
      expect(await failure(() => embed(image, exact(limit + 1), { passphrase: null }))).toBe('capacity')
    }
  })

  it('RGBA では、透明でない画素だけで上限と下限が決まる', async () => {
    for (const visible of [1365, 1366, 3000]) {
      const pixels = scene(100, 80, 4).map((v, i) => (i % 4 === 3 ? (((i >> 2) * 7) % 8000 < visible ? 200 : 0) : v))
      const image = samplePng(100, 80, { channels: 4, pixels })
      const limit = capacity(image).capacity
      if (visible === 1365) {
        expect(limit).toBe(0)
        continue
      }
      const { image: output } = await embed(image, exact(limit), { passphrase: null })
      expect(await extract(output, { passphrase: null })).toEqual(exact(limit))
      expect(await failure(() => embed(image, exact(limit + 1), { passphrase: null }))).toBe('capacity')
      // libpng 系のデコーダーで読んでも、差は ±1 で、アルファと透明画素は変わらない
      const after = await sharp(output).raw().toBuffer()
      for (let i = 0; i < pixels.length; i++) {
        const fixed = i % 4 === 3 || pixels[i | 3] === 0
        expect(Math.abs(after[i] - pixels[i])).toBeLessThanOrEqual(fixed ? 0 : 1)
      }
    }
  })

  it('要素が 4,095 個の画像(1365×1)には入らない', async () => {
    const image = samplePng(1365, 1)
    expect(capacity(image).capacity).toBe(0)
    expect(await failure(() => embed(image, exact(10), { passphrase: null }))).toBe('capacity')
    expect(await failure(() => extract(image, { passphrase: null }))).toBe('no-data')
  })

  it('データなし、誤ったパスフレーズ、破損は同じエラーになる', async () => {
    const image = samplePng(100, 80)
    const { image: output } = await embed(image, exact(500), { passphrase })
    const pixels = decodePixels(parsePng(output))
    for (let i = 0; i < pixels.length; i += 11) pixels[i] ^= 1
    const damaged = encodePng({ width: 100, height: 80, channels: 3, pixels, beforeData: [], afterData: [] })
    const messages = new Set<string>()
    for (const [target, pass] of [[image, passphrase], [output, '違う'], [output, null], [damaged, passphrase]] as const) {
      const result = await extract(target, { passphrase: pass }).catch((error) => `${error.code}: ${error.message}`)
      expect(result).toMatch(/^no-data/)
      messages.add(String(result))
    }
    expect([...messages]).toHaveLength(1)
  })

  it('画像の見た目はほとんど変わらない', async () => {
    const pixels = scene(200, 200, 3)
    const { image, notices } = await embed(samplePng(200, 200, { pixels }), exact(1000), { passphrase: null })
    const after = decodePixels(parsePng(image))
    expect(Math.max(...after.map((v, i) => Math.abs(v - pixels[i])))).toBeLessThanOrEqual(1)
    expect(after.filter((v, i) => v !== pixels[i]).length / pixels.length).toBeLessThan(0.05)
    expect(notices).toEqual([])
  })
})

it('ビット変換の補助: 端数のビットは捨てない長さで使う', () => {
  expect(fromBits(toBits(randomData(33)))).toEqual(randomData(33))
})
