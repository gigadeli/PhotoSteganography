import { deflateSync } from 'fflate'
import { concat, u16le, u32le } from './bytes.ts'
import { noData, StegoError } from './errors.ts'
import { inflateRaw } from './inflate.ts'

export interface StegoFile {
  name: string
  data: Uint8Array
}

/** 埋め込む内容。文字列は、名前を持たない文章として扱う */
export type Content = string | StegoFile[]

export interface PackedContainer {
  stored: Uint8Array
  compressed: boolean
  unpackedLength: number
}

export const MAX_FILES = 1000
export const MAX_NAME_BYTES = 255
export const DEFAULT_MAX_UNPACKED = 256 * 1024 * 1024

/** 個数の欄に入れて、ファイルの代わりに文章が続くことを示す値 */
const TEXT_UTF8 = 0
const TEXT_UTF16 = 0xffff

const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const utf16Decoder = new TextDecoder('utf-16le', { fatal: true, ignoreBOM: true })

/** 内容を §8.4 のコンテナにまとめ、短くなる場合だけ raw deflate で圧縮する */
export function packContainer(content: Content, maxUnpacked = DEFAULT_MAX_UNPACKED): PackedContainer {
  if (typeof content !== 'string') return compress(joinFiles(content, maxUnpacked))
  if (content === '') throw new StegoError('input', '文章が空です')
  if (!content.isWellFormed()) throw new StegoError('input', '文章に不正な文字が含まれています')
  // 日本語は UTF-16 のほうが短いことが多い。圧縮した後の長さで選ぶ
  const candidates = [concat(u16le(TEXT_UTF8), encoder.encode(content)), concat(u16le(TEXT_UTF16), encodeUtf16(content))]
  if (candidates[0].length > maxUnpacked) throw new StegoError('limit', '展開後のサイズが上限を超えました')
  const [utf8, utf16] = candidates.map(compress)
  return utf16.stored.length < utf8.stored.length && utf16.unpackedLength <= maxUnpacked ? utf16 : utf8
}

function encodeUtf16(text: string): Uint8Array {
  const out = new Uint8Array(text.length * 2)
  for (let i = 0; i < text.length; i++) out.set(u16le(text.charCodeAt(i)), i * 2)
  return out
}

function compress(packed: Uint8Array): PackedContainer {
  const deflated = deflateSync(packed, { level: 9 })
  if (deflated.length < packed.length) {
    return { stored: deflated, compressed: true, unpackedLength: packed.length }
  }
  return { stored: packed, compressed: false, unpackedLength: packed.length }
}

/** 名前は渡された文字列をそのまま格納する(正規化や無害化はしない) */
function joinFiles(files: StegoFile[], maxUnpacked: number): Uint8Array {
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

  return concat(...parts)
}

/**
 * コンテナを展開して内容に戻す。不正は原因によらず no-data にする。
 */
export function unpackContainer(stored: Uint8Array, compressed: boolean, unpackedLength: number): Content {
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
    if (count === TEXT_UTF8 || count === TEXT_UTF16) {
      const text = (count === TEXT_UTF8 ? decoder : utf16Decoder).decode(raw.subarray(offset))
      if (text === '') throw noData()
      return text
    }
    if (count > MAX_FILES) throw noData()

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
