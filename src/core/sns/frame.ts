import { ascii, concat, u16le, u32le, view } from '../bytes.ts'
import { DEFAULT_MAX_UNPACKED, unpackContainer, type PackedContainer, type StegoFile } from '../container.ts'
import { derive, masterKey, open, PROTOCOL, SALT_BYTES, seal, TAG_BYTES, type Passphrase } from '../crypto.ts'
import { StegoError } from '../errors.ts'
import type { Grid } from './grid.ts'
import { elementCount, type Profile } from './qim.ts'

const FLAG_COMPRESSED = 1
/** flags、storedLength、unpackedLength */
const INNER_HEADER = 7
export const FRAME_OVERHEAD = SALT_BYTES + INNER_HEADER + TAG_BYTES

/** フレームの全長。格子とプロファイルだけで決まるので、平文のヘッダは要らない(§9.5) */
export function frameLength(profile: Profile, grid: Grid): number {
  const codeBits = Math.floor(elementCount(profile, grid) / (2 * profile.repeat))
  return Math.floor((codeBits - 6) / 8)
}

/** 格納できるコンテナ(圧縮後)の最大バイト数 */
export function frameCapacity(profile: Profile, grid: Grid): number {
  return Math.min(0xffff, frameLength(profile, grid) - FRAME_OVERHEAD)
}

/** 画像の寸法や形式は含めない。サイトが変えるため */
function associatedData(profile: Profile, grid: Grid, salt: Uint8Array): Uint8Array {
  return concat(ascii(`${PROTOCOL}/sns`), Uint8Array.of(profile.id), u16le(grid.columns), u16le(grid.rows), salt)
}

async function snsKeys(passphrase: Passphrase, salt: Uint8Array): Promise<{ key: Uint8Array; nonce: Uint8Array }> {
  const master = await masterKey(passphrase, salt)
  return { key: derive(master, salt, 'sns-key', 32), nonce: derive(master, salt, 'sns-nonce', 24) }
}

export async function buildFrame(
  profile: Profile,
  grid: Grid,
  packed: PackedContainer,
  passphrase: Passphrase,
  salt: Uint8Array,
): Promise<Uint8Array> {
  const plain = new Uint8Array(frameLength(profile, grid) - SALT_BYTES - TAG_BYTES)
  plain[0] = packed.compressed ? FLAG_COMPRESSED : 0
  plain.set(u16le(packed.stored.length), 1)
  plain.set(u32le(packed.unpackedLength), 3)
  plain.set(packed.stored, INNER_HEADER)
  const { key, nonce } = await snsKeys(passphrase, salt)
  return concat(salt, seal(key, nonce, associatedData(profile, grid, salt), plain))
}

/** 認証に失敗したら null */
export async function openFrame(
  profile: Profile,
  grid: Grid,
  frame: Uint8Array,
  passphrase: Passphrase,
  maxUnpacked = DEFAULT_MAX_UNPACKED,
): Promise<StegoFile[] | null> {
  const salt = frame.slice(0, SALT_BYTES)
  const { key, nonce } = await snsKeys(passphrase, salt)
  const plain = open(key, nonce, associatedData(profile, grid, salt), frame.subarray(SALT_BYTES))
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
