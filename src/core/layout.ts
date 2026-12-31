import { u32le } from './bytes.ts'
import { publicKey, Stream } from './crypto.ts'
import { StegoError } from './errors.ts'

export const SALT_ELEMENTS = 1024
export const HEADER_ELEMENTS = 2048
export const RESERVED_ELEMENTS = SALT_ELEMENTS + HEADER_ELEMENTS
export const MIN_ELEMENTS = 4096
export const MAX_ELEMENTS = 75_000_000

export function checkElementCount(n: number): void {
  if (n > MAX_ELEMENTS) {
    const digits = (value: number) => value.toLocaleString('en-US')
    throw new StegoError('limit', `画像が大きすぎます(要素数 ${digits(n)}、上限 ${digits(MAX_ELEMENTS)})`)
  }
}

/** salt を置く要素の番号。画像の寸法だけから決まり、鍵を使わない(§8.2-1) */
export function saltPositions(format: number, width: number, height: number, n: number): Uint32Array {
  const stream = new Stream(
    publicKey('public-layout', Uint8Array.of(format), u32le(width), u32le(height), u32le(n)),
  )
  const seen = new Set<number>()
  while (seen.size < SALT_ELEMENTS) seen.add(stream.uniform(n))
  return Uint32Array.from(seen)
}

/** Fisher–Yates。`i = 末尾..1`、`j = uniform(i + 1)` */
export function shuffle(items: Uint32Array, stream: Stream): void {
  for (let i = items.length - 1; i > 0; i--) {
    const j = stream.uniform(i + 1)
    const item = items[i]
    items[i] = items[j]
    items[j] = item
  }
}

/** salt に使わなかった要素を鍵付きで並べ替える。先頭 2,048 個がヘッダ、残りが本文(§8.2-2) */
export function keyedPositions(permutationKey: Uint8Array, salt: Uint32Array, n: number): Uint32Array {
  const used = new Uint8Array(n)
  for (const position of salt) used[position] = 1
  const rest = new Uint32Array(n - salt.length)
  for (let i = 0, k = 0; i < n; i++) if (used[i] === 0) rest[k++] = i
  shuffle(rest, new Stream(permutationKey))
  return rest
}
