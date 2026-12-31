/**
 * ファイルモードのオーバーライド(§16.1)。画質と引き換えに、入る量を増やす。
 *
 * 目立ちにくさは考えず、値を `2^b` で割った余りに b ビットずつ直接書く。
 * b は、元の画像に加わる誤差の幅が `limit` に収まる最大の数で、要素の刻み(量子化幅)から決まる。
 */
import { ascii, concat, fromBits, toBits, u32le, view } from './bytes.ts'
import { DEFAULT_MAX_UNPACKED, unpackContainer, type Content, type PackedContainer } from './container.ts'
import { fileKeys, open, PROTOCOL, SALT_BYTES, seal, TAG_BYTES, type Passphrase } from './crypto.ts'
import { noData, StegoError } from './errors.ts'
import { MAX_ELEMENTS } from './layout.ts'

/** 画像の値を直接読む口。番号は 0 から `count - 1` */
export interface RawValues {
  format: number
  count: number
  min: number
  max: number
  read(element: number): number
  /** 値を 1 変えたときの、画像への影響の大きさ(1〜65535)。PNG では 1、JPEG では量子化幅 */
  scale(element: number): number
  /** `scale` の値ごとの、要素の数 */
  scales: Map<number, number>
}

export interface RawElements extends RawValues {
  write(element: number, value: number): void
}

/** 許す誤差の幅。内容が入る最も小さいものを使う */
export const LIMITS = [2, 3, 4, 6, 8, 12, 16, 24, 32, 48, 64]

const VERSION = 1
const FLAG_COMPRESSED = 1
const HEADER_BYTES = 16
const SEALED_HEADER_BYTES = HEADER_BYTES + TAG_BYTES
/** salt と暗号化ヘッダ。`limit` がわかる前に読むので、1 要素に 1 ビットずつ置く */
const FIXED_BITS = (SALT_BYTES + SEALED_HEADER_BYTES) * 8

/** `scale` ごとの、1 要素に書くビット数。`scale * 2^b <= limit` となる最大の b。なければ 0 */
export function bitTable(limit: number): Uint8Array {
  // 抽出する画像の量子化表は 16 bit のこともあるので、その範囲を引けるようにしておく
  const table = new Uint8Array(65536)
  for (let scale = 1; scale * 2 <= limit; scale++) {
    while (scale * 2 ** (table[scale] + 1) <= limit) table[scale]++
  }
  return table
}

function gcd(a: number, b: number): number {
  while (b !== 0) [a, b] = [b, a % b]
  return a
}

/**
 * 要素を画像全体に散らして 1 回ずつ訪れる順序。`n` と互いに素な歩幅で進む。
 * 内容が少ないときに、変更が一部に固まらないようにする。
 */
export class Walk {
  readonly #n: number
  readonly #stride: number
  #at = 0

  constructor(n: number) {
    let stride = Math.max(1, Math.floor(n * 0.6180339887498949))
    while (gcd(stride, n) !== 1) stride++
    this.#n = n
    this.#stride = stride
  }

  next(): number {
    const at = this.#at
    this.#at += this.#stride
    if (this.#at >= this.#n) this.#at -= this.#n
    return at
  }
}

/** 本文に使えるバイト数。画像が小さければ負 */
function bodyBytes(raw: RawValues, limit: number): number {
  if (raw.count <= FIXED_BITS) return -1
  const table = bitTable(limit)
  let bits = 0
  for (const [scale, count] of raw.scales) bits += table[scale] * count
  const order = new Walk(raw.count)
  for (let i = 0; i < FIXED_BITS; i++) bits -= table[raw.scale(order.next())]
  return Math.floor(bits / 8)
}

/**
 * 格納できるコンテナ(圧縮後)の最大バイト数。入らなければ負の値になりうる。
 * JPEG では通常の方法より多くの要素を使うので、要素が多すぎても、通常の方法は使えることがある
 */
export function overrideCapacity(raw: RawValues): number {
  if (raw.count > MAX_ELEMENTS) return -1
  return bodyBytes(raw, LIMITS.at(-1)!) - TAG_BYTES
}

/** `value` に最も近く、`2^bits` で割った余りが `symbol` になる値 */
export function nearest(value: number, bits: number, symbol: number, min: number, max: number): number {
  const size = 1 << bits
  const mask = size - 1
  let next = value - ((value - symbol) & mask)
  if (value - next > size >> 1) next += size
  if (next < min) next += size
  if (next > max) next -= size
  return next
}

function associatedData(raw: RawValues, salt: Uint8Array): Uint8Array {
  return concat(ascii(`${PROTOCOL}/override`), Uint8Array.of(raw.format), u32le(raw.count), salt)
}

/** 内容を書き込み、使った誤差の幅を返す。入るかどうかは呼び出し側で確かめておく */
export async function embedOverride(
  raw: RawElements,
  packed: PackedContainer,
  passphrase: Passphrase,
  salt: Uint8Array,
): Promise<number> {
  const sealedLength = packed.stored.length + TAG_BYTES
  const limit = LIMITS.find((candidate) => bodyBytes(raw, candidate) >= sealedLength)
  if (limit === undefined) throw new RangeError('オーバーライド: 内容が入らない')
  const keys = await fileKeys(passphrase, salt)
  const aad = associatedData(raw, salt)
  const header = concat(
    Uint8Array.of(VERSION, packed.compressed ? FLAG_COMPRESSED : 0, limit, 0),
    u32le(sealedLength),
    u32le(packed.unpackedLength),
    u32le(0),
  )
  const sealedHeader = seal(keys.headerKey, keys.headerNonce, aad, header)
  const body = seal(keys.bodyKey, keys.bodyNonce, concat(aad, sealedHeader), packed.stored)

  const table = bitTable(limit)
  const order = new Walk(raw.count)
  const put = (element: number, bits: number, symbol: number) =>
    raw.write(element, nearest(raw.read(element), bits, symbol, raw.min, raw.max))
  for (const bit of toBits(concat(salt, sealedHeader))) put(order.next(), 1, bit)
  const total = body.length * 8
  for (let at = 0; at < total; ) {
    const element = order.next()
    const bits = Math.min(table[raw.scale(element)], total - at)
    if (bits === 0) continue
    let symbol = 0
    for (let b = 0; b < bits; b++, at++) symbol |= ((body[at >> 3] >> (at & 7)) & 1) << b
    put(element, bits, symbol)
  }
  return limit
}

/** 取り出せない理由は区別しない。資源の上限を超えた場合だけ `limit` にする */
export async function extractOverride(raw: RawValues, passphrase: Passphrase, maxUnpacked = DEFAULT_MAX_UNPACKED): Promise<Content> {
  if (raw.count <= FIXED_BITS || raw.count > MAX_ELEMENTS) throw noData()
  const order = new Walk(raw.count)
  const fixed = fromBits(Uint8Array.from({ length: FIXED_BITS }, () => raw.read(order.next()) & 1))
  const salt = fixed.slice(0, SALT_BYTES)
  const sealedHeader = fixed.subarray(SALT_BYTES)
  const keys = await fileKeys(passphrase, salt)
  const aad = associatedData(raw, salt)
  const header = open(keys.headerKey, keys.headerNonce, aad, sealedHeader)
  if (header === null) throw noData()

  const fields = view(header)
  const [version, flags, limit, reserved] = header
  const sealedLength = fields.getUint32(4, true)
  const unpackedLength = fields.getUint32(8, true)
  const compressed = (flags & FLAG_COMPRESSED) !== 0
  if (version !== VERSION || (flags & ~FLAG_COMPRESSED) !== 0 || !LIMITS.includes(limit)) throw noData()
  if (reserved !== 0 || fields.getUint32(12, true) !== 0) throw noData()
  if (sealedLength < TAG_BYTES || sealedLength > bodyBytes(raw, limit)) throw noData()
  if (!compressed && sealedLength - TAG_BYTES !== unpackedLength) throw noData()
  if (unpackedLength > maxUnpacked) {
    throw new StegoError('limit', `展開後のサイズ(${unpackedLength.toLocaleString('en-US')} バイト)が上限を超えています`)
  }

  const table = bitTable(limit)
  const body = new Uint8Array(sealedLength)
  const total = sealedLength * 8
  let at = 0
  // 入ることは上で確かめたが、細工した画像でも必ず終わるよう、残りの要素の数で打ち切る
  for (let rest = raw.count - FIXED_BITS; at < total && rest > 0; rest--) {
    const element = order.next()
    const bits = Math.min(table[raw.scale(element)], total - at)
    const symbol = raw.read(element)
    for (let b = 0; b < bits; b++, at++) body[at >> 3] |= ((symbol >> b) & 1) << (at & 7)
  }
  if (at < total) throw noData()
  const stored = open(keys.bodyKey, keys.bodyNonce, concat(aad, sealedHeader), body)
  if (stored === null) throw noData()
  return unpackContainer(stored, compressed, unpackedLength)
}
