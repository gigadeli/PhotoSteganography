import { deflateSync } from 'fflate'
import { concat, u16le, u32le } from './bytes.ts'
import { noData, StegoError } from './errors.ts'
import { inflateRaw } from './inflate.ts'

export interface StegoFile {
  name: string
  data: Uint8Array
}

export interface PackedContainer {
  stored: Uint8Array
  compressed: boolean
  unpackedLength: number
}

export const MAX_FILES = 1000
export const MAX_NAME_BYTES = 255
export const DEFAULT_MAX_UNPACKED = 256 * 1024 * 1024

const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

/**
 * ファイル列を §8.4 のコンテナにまとめ、短くなる場合だけ raw deflate で圧縮する。
 * 名前は渡された文字列をそのまま格納する(正規化や無害化はしない)。
 */
export function packContainer(files: StegoFile[], maxUnpacked = DEFAULT_MAX_UNPACKED): PackedContainer {
  if (files.length === 0) throw new StegoError('input', 'ファイルがありません')
  if (files.length > MAX_FILES) throw new StegoError('limit', `ファイル数が上限 ${MAX_FILES} を超えました`)

  const names: Uint8Array[] = []
  let total = 2
  for (const file of files) {
    if (file.name.length === 0 || !file.name.isWellFormed()) {
      throw new StegoError('input', 'ファイル名が空、または不正です')
    }
    const name = encoder.encode(file.name)
    if (name.length > MAX_NAME_BYTES) {
      throw new StegoError('limit', `ファイル名が上限 ${MAX_NAME_BYTES} B を超えました`)
    }
    total += 2 + name.length + 4 + file.data.length
    if (total > maxUnpacked) throw new StegoError('limit', '展開後のサイズが上限を超えました')
    names.push(name)
  }

  const parts: Uint8Array[] = [u16le(files.length)]
  for (let i = 0; i < files.length; i++) {
    parts.push(u16le(names[i].length), names[i], u32le(files[i].data.length))
  }
  for (const file of files) parts.push(file.data)

  const packed = concat(...parts)
  const deflated = deflateSync(packed, { level: 9 })
  if (deflated.length < packed.length) {
    return { stored: deflated, compressed: true, unpackedLength: packed.length }
  }
  return { stored: packed, compressed: false, unpackedLength: packed.length }
}

/**
 * コンテナを展開してファイル列に戻す。不正は原因によらず no-data にする。
 */
export function unpackContainer(stored: Uint8Array, compressed: boolean, unpackedLength: number): StegoFile[] {
  try {
    if (!Number.isSafeInteger(unpackedLength) || unpackedLength < 0 || unpackedLength > 0xffffffff) throw noData()

    let raw: Uint8Array
    if (compressed) {
      // DEFLATE の最大展開率は 1 マッチ 258 B / 2 bit = 1032 倍。それを超える長さは確保前に拒否する。
      if (unpackedLength > stored.length * 1032) throw noData()
      raw = inflateRaw(stored, unpackedLength)
    } else {
      if (stored.length !== unpackedLength) throw noData()
      raw = stored
    }

    let offset = 0
    const need = (length: number) => {
      if (offset + length > raw.length) throw noData()
    }

    need(2)
    const count = raw[offset] | (raw[offset + 1] << 8)
    offset += 2
    if (count === 0 || count > MAX_FILES) throw noData()

    const descriptors: { name: string; size: number }[] = []
    let total = 0
    for (let i = 0; i < count; i++) {
      need(2)
      const nameLen = raw[offset] | (raw[offset + 1] << 8)
      offset += 2
      if (nameLen === 0 || nameLen > MAX_NAME_BYTES) throw noData()
      need(nameLen)
      const nameBytes = raw.subarray(offset, offset + nameLen)
      offset += nameLen
      const name = decoder.decode(nameBytes)
      need(4)
      const size =
        (raw[offset] | (raw[offset + 1] << 8) | (raw[offset + 2] << 16) | (raw[offset + 3] << 24)) >>> 0
      offset += 4
      total += size
      descriptors.push({ name, size })
    }

    if (offset + total !== raw.length) throw noData()

    const files: StegoFile[] = []
    for (const descriptor of descriptors) {
      need(descriptor.size)
      // 元バッファと共有しない独立したコピーを返す
      const data = new Uint8Array(raw.subarray(offset, offset + descriptor.size))
      offset += descriptor.size
      files.push({ name: descriptor.name, data })
    }
    if (offset !== raw.length) throw noData()
    return files
  } catch {
    throw noData()
  }
}
