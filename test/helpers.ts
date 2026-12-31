import { ascii, concat, view } from '../src/core/bytes.ts'
import { encodePng, type PngChunk } from '../src/core/png/codec.ts'
import { StegoError, type StegoErrorCode } from '../src/core/errors.ts'

/** 再現できる擬似乱数(xorshift32)。0 以上 1 未満 */
export function rng(seed: number): () => number {
  let x = seed | 0 || 1
  return () => {
    x ^= x << 13
    x ^= x >>> 17
    x ^= x << 5
    return (x >>> 0) / 4294967296
  }
}

export function randomData(length: number, seed = 1): Uint8Array {
  const next = rng(seed)
  return Uint8Array.from({ length }, () => next() * 256)
}

/** なだらかな濃淡、模様、雑音、飽和した領域を含む画素 */
export function scene(width: number, height: number, channels: 3 | 4, seed = 1): Uint8Array {
  const next = rng(seed)
  const pixels = new Uint8Array(width * height * channels)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const at = (y * width + x) * channels
      const wave = 40 * Math.sin(x / 9) * Math.cos(y / 13)
      const noise = x > width / 2 ? (next() - 0.5) * 40 : (next() - 0.5) * 3
      for (let c = 0; c < 3; c++) {
        const base = (255 * (x + (c + 1) * y)) / (width + (c + 1) * height)
        pixels[at + c] = Math.min(255, Math.max(0, base * 1.3 - 30 + wave + noise))
      }
      if (channels === 4) pixels[at + 3] = (x + y) % 7 === 0 ? 0 : 128 + ((x * y) % 128)
    }
  }
  return pixels
}

export interface PngSample {
  channels?: 3 | 4
  pixels?: Uint8Array
  beforeData?: PngChunk[]
  afterData?: PngChunk[]
}

export function samplePng(width: number, height: number, sample: PngSample = {}): Uint8Array {
  const { channels = 3, beforeData = [], afterData = [] } = sample
  const pixels = sample.pixels ?? scene(width, height, channels)
  return encodePng({ width, height, channels, pixels, beforeData, afterData })
}

export function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff
  for (const b of bytes) {
    c ^= b
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  }
  return (c ^ 0xffffffff) >>> 0
}

/** コーデックを通さずにチャンクを組み立てる。壊れた PNG を作るときに使う */
export function rawChunk(type: string, data: Uint8Array): Uint8Array {
  const body = concat(ascii(type), data)
  const out = new Uint8Array(12 + data.length)
  view(out).setUint32(0, data.length)
  out.set(body, 4)
  view(out).setUint32(8 + data.length, crc32(body))
  return out
}

/** 失敗した StegoError の種類。成功したら undefined */
export async function failure(run: () => unknown): Promise<StegoErrorCode | undefined> {
  try {
    await run()
    return undefined
  } catch (error) {
    if (error instanceof StegoError) return error.code
    throw error
  }
}
