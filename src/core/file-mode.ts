import { concat, fromBits, toBits, u32le, view } from './bytes.ts'
import { DEFAULT_MAX_UNPACKED, unpackContainer, type PackedContainer, type StegoFile } from './container.ts'
import type { Cover, Elements } from './cover.ts'
import {
  associatedData,
  fileKeys,
  open,
  SALT_BYTES,
  seal,
  TAG_BYTES,
  type Passphrase,
} from './crypto.ts'
import { noData, StegoError } from './errors.ts'
import {
  checkElementCount,
  HEADER_ELEMENTS,
  keyedPositions,
  MIN_ELEMENTS,
  RESERVED_ELEMENTS,
  saltPositions,
} from './layout.ts'
import { inlineStc, maxBodyBits, segments, stcExtract, type StcRunner } from './stc.ts'

const HEADER_BYTES = 16
const SEALED_HEADER_BYTES = HEADER_BYTES + TAG_BYTES
const VERSION = 1
const BODY_PROFILE = 1
const FLAG_COMPRESSED = 1
/** salt と暗号化ヘッダのビット数 */
const FIXED_BITS = (SALT_BYTES + SEALED_HEADER_BYTES) * 8

/** 格納できるコンテナ(圧縮後)の最大バイト数。入らなければ負の値になりうる */
export function maxStored(cover: Cover): number {
  const n = cover.parity.length
  checkElementCount(n)
  if (n < MIN_ELEMENTS) return -1
  const bits = Math.min(cover.bitLimit - FIXED_BITS, maxBodyBits(n - RESERVED_ELEMENTS))
  return Math.floor(bits / 8) - TAG_BYTES
}

/** 埋め込みに使う総ビット数(管理情報を含む) */
export function usedBits(stored: number): number {
  return FIXED_BITS + (stored + TAG_BYTES) * 8
}

/**
 * 偶奇を反転する要素を 1 とした列を返す。
 * salt は呼び出し側が毎回新しく生成する(固定テストベクトルの作成時だけ固定値を渡す)。
 */
export async function embedElements(
  elements: Elements,
  costs: Float32Array,
  packed: PackedContainer,
  passphrase: Passphrase,
  salt: Uint8Array,
  stc: StcRunner = inlineStc,
): Promise<Uint8Array> {
  const { format, width, height, parity } = elements
  const n = parity.length
  const change = new Uint8Array(n)
  const place = async (positions: Uint32Array, bits: Uint8Array) => {
    const partParity = new Uint8Array(positions.length)
    const partCost = new Float32Array(positions.length)
    for (let i = 0; i < positions.length; i++) {
      partParity[i] = parity[positions[i]]
      partCost[i] = costs[positions[i]]
    }
    const partChange = await stc.run(partParity, partCost, bits)
    for (let i = 0; i < positions.length; i++) change[positions[i]] = partChange[i]
  }

  const publicPositions = saltPositions(format, width, height, n)
  await place(publicPositions, toBits(salt))

  const keys = await fileKeys(passphrase, salt)
  const aad = associatedData(format, n, salt)
  const header = concat(
    Uint8Array.of(VERSION, packed.compressed ? FLAG_COMPRESSED : 0, BODY_PROFILE, 0),
    u32le(packed.stored.length + TAG_BYTES),
    u32le(packed.unpackedLength),
    u32le(0),
  )
  const sealedHeader = seal(keys.headerKey, keys.headerNonce, aad, header)
  const sealedBody = seal(keys.bodyKey, keys.bodyNonce, concat(aad, sealedHeader), packed.stored)

  const positions = keyedPositions(keys.permutationKey, publicPositions, n)
  await place(positions.subarray(0, HEADER_ELEMENTS), toBits(sealedHeader))
  const body = positions.subarray(HEADER_ELEMENTS)
  const bits = toBits(sealedBody)
  // セグメントは独立しているので、結果は計算の順番に左右されない
  const waiting = segments(body.length, bits.length)
  const work = async () => {
    for (let s = waiting.shift(); s !== undefined; s = waiting.shift()) {
      await place(body.subarray(s.elementStart, s.elementEnd), bits.slice(s.bitStart, s.bitEnd))
    }
  }
  await Promise.all(Array.from({ length: stc.concurrency }, work))
  return change
}

function gather(parity: Uint8Array, positions: Uint32Array): Uint8Array {
  const out = new Uint8Array(positions.length)
  for (let i = 0; i < out.length; i++) out[i] = parity[positions[i]]
  return out
}

/** 取り出せない理由は区別しない。資源の上限を超えた場合だけ `limit` にする */
export async function extractElements(
  elements: Elements,
  passphrase: Passphrase,
  maxUnpacked = DEFAULT_MAX_UNPACKED,
): Promise<StegoFile[]> {
  const { format, width, height, parity } = elements
  const n = parity.length
  checkElementCount(n)
  if (n < MIN_ELEMENTS) throw noData()

  const publicPositions = saltPositions(format, width, height, n)
  const salt = fromBits(stcExtract(gather(parity, publicPositions), SALT_BYTES * 8))
  const keys = await fileKeys(passphrase, salt)
  const aad = associatedData(format, n, salt)

  const positions = keyedPositions(keys.permutationKey, publicPositions, n)
  const headerParity = gather(parity, positions.subarray(0, HEADER_ELEMENTS))
  const sealedHeader = fromBits(stcExtract(headerParity, SEALED_HEADER_BYTES * 8))
  const header = open(keys.headerKey, keys.headerNonce, aad, sealedHeader)
  if (header === null) throw noData()

  const fields = view(header)
  const [version, flags, profile, reserved] = header
  const sealedLength = fields.getUint32(4, true)
  const unpackedLength = fields.getUint32(8, true)
  const compressed = (flags & FLAG_COMPRESSED) !== 0
  if (version !== VERSION || (flags & ~FLAG_COMPRESSED) !== 0 || profile !== BODY_PROFILE) throw noData()
  if (reserved !== 0 || fields.getUint32(12, true) !== 0) throw noData()

  const body = positions.subarray(HEADER_ELEMENTS)
  if (sealedLength < TAG_BYTES || sealedLength * 8 > maxBodyBits(body.length)) throw noData()
  if (!compressed && sealedLength - TAG_BYTES !== unpackedLength) throw noData()
  if (unpackedLength > maxUnpacked) {
    throw new StegoError('limit', `展開後のサイズ(${unpackedLength.toLocaleString('en-US')} バイト)が上限を超えています`)
  }

  const bits = new Uint8Array(sealedLength * 8)
  for (const s of segments(body.length, bits.length)) {
    const part = gather(parity, body.subarray(s.elementStart, s.elementEnd))
    bits.set(stcExtract(part, s.bitEnd - s.bitStart), s.bitStart)
  }
  const stored = open(keys.bodyKey, keys.bodyNonce, concat(aad, sealedHeader), fromBits(bits))
  if (stored === null) throw noData()
  return unpackContainer(stored, compressed, unpackedLength)
}
