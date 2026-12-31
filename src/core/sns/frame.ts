import { ascii, concat, equal, u16le, u32le, view } from '../bytes.ts'
import { DEFAULT_MAX_UNPACKED, unpackContainer, type PackedContainer, type StegoFile } from '../container.ts'
import { derive, masterKey, open, PROTOCOL, SALT_BYTES, seal, TAG_BYTES, type Passphrase } from '../crypto.ts'
import { StegoError } from '../errors.ts'
import { codedLength } from './conv.ts'
import type { Grid } from './grid.ts'
import { maxCodeLength } from './projection.ts'

const FLAG_COMPRESSED = 1
/** flags、storedLength、unpackedLength */
const INNER_HEADER = 7
const CHECKSUM_BYTES = 2
export const FRAME_OVERHEAD = SALT_BYTES + INNER_HEADER + TAG_BYTES + CHECKSUM_BYTES

/**
 * フレームの全長の候補。内容が少ないほど短いものを使い、画像の変更を減らす。
 * 抽出側はすべての長さを試すので、平文のヘッダは要らない(§9.5)。
 */
export const FRAME_SIZES = [64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384, 448, 512, 640]

/** この格子に置けるフレームの長さ */
export function frameSizes(grid: Grid): number[] {
  return FRAME_SIZES.filter((size) => codedLength(size * 8) <= maxCodeLength(grid))
}

/** CRC-16/CCITT-FALSE */
function checksum(bytes: Uint8Array): Uint8Array {
  let crc = 0xffff
  for (const byte of bytes) {
    crc ^= byte << 8
    for (let k = 0; k < 8; k++) crc = ((crc << 1) ^ (crc & 0x8000 ? 0x1021 : 0)) & 0xffff
  }
  return u16le(crc)
}

export function withChecksum(body: Uint8Array): Uint8Array {
  return concat(body, checksum(body))
}

/**
 * 時間のかかる鍵の計算の前に、候補を絞るための検査。
 * 検査値だけを読み違えたフレームも捨てるが、本体が無傷でそれだけが壊れることはまれなので、受け入れる。
 */
export function hasValidChecksum(frame: Uint8Array): boolean {
  return equal(checksum(frame.subarray(0, -CHECKSUM_BYTES)), frame.subarray(-CHECKSUM_BYTES))
}

/** 画像の寸法や形式は含めない。サイトが変えるため */
function associatedData(grid: Grid, size: number, salt: Uint8Array): Uint8Array {
  return concat(ascii(`${PROTOCOL}/sns`), u16le(grid.columns), u16le(grid.rows), u16le(size), salt)
}

async function snsKeys(passphrase: Passphrase, salt: Uint8Array): Promise<{ key: Uint8Array; nonce: Uint8Array }> {
  const master = await masterKey(passphrase, salt)
  return { key: derive(master, salt, 'sns-key', 32), nonce: derive(master, salt, 'sns-nonce', 24) }
}

/** 全長が `size` のフレームを作る */
export async function buildFrame(
  grid: Grid,
  size: number,
  packed: PackedContainer,
  passphrase: Passphrase,
  salt: Uint8Array,
): Promise<Uint8Array> {
  const plain = new Uint8Array(size - FRAME_OVERHEAD + INNER_HEADER)
  plain[0] = packed.compressed ? FLAG_COMPRESSED : 0
  plain.set(u16le(packed.stored.length), 1)
  plain.set(u32le(packed.unpackedLength), 3)
  plain.set(packed.stored, INNER_HEADER)
  const { key, nonce } = await snsKeys(passphrase, salt)
  return withChecksum(concat(salt, seal(key, nonce, associatedData(grid, size, salt), plain)))
}

/** 認証に失敗したら null */
export async function openFrame(
  grid: Grid,
  frame: Uint8Array,
  passphrase: Passphrase,
  maxUnpacked = DEFAULT_MAX_UNPACKED,
): Promise<StegoFile[] | null> {
  const salt = frame.slice(0, SALT_BYTES)
  const { key, nonce } = await snsKeys(passphrase, salt)
  const sealed = frame.subarray(SALT_BYTES, -CHECKSUM_BYTES)
  const plain = open(key, nonce, associatedData(grid, frame.length, salt), sealed)
  if (plain === null) return null

  const fields = view(plain)
  const flags = plain[0]
  const storedLength = fields.getUint16(1, true)
  const unpackedLength = fields.getUint32(3, true)
  const stored = plain.subarray(INNER_HEADER, INNER_HEADER + storedLength)
  const compressed = (flags & FLAG_COMPRESSED) !== 0
  const padding = plain.subarray(INNER_HEADER + storedLength)
  const valid =
    (flags & ~FLAG_COMPRESSED) === 0 &&
    stored.length === storedLength &&
    (compressed || storedLength === unpackedLength) &&
    padding.every((byte) => byte === 0)
  if (!valid) return null
  if (unpackedLength > maxUnpacked) throw new StegoError('limit', '展開後のサイズが上限を超えています')
  return unpackContainer(stored, compressed, unpackedLength)
}
