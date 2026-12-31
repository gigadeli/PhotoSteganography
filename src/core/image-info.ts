/** 外部の復号器に渡す前に、形式、寸法、構造をヘッダーだけから調べる */
import { ascii, equal, view } from './bytes.ts'
import { StegoError } from './errors.ts'
import { isJpeg, MAX_JPEG_SCANS, MAX_JPEG_SEGMENTS } from './jpeg/codec.ts'
import { isPng, readChunks } from './png/codec.ts'

export type ImageFormat = 'PNG' | 'JPEG' | 'WebP' | 'AVIF'

export interface ImageSize {
  width: number
  height: number
}

/** SNS モードで扱う画素数の上限 */
export const MAX_PIXELS = 100_000_000

const tag = (bytes: Uint8Array, at: number) => String.fromCharCode(...bytes.subarray(at, at + 4))

export function detectFormat(bytes: Uint8Array): ImageFormat | null {
  if (isPng(bytes)) return 'PNG'
  if (isJpeg(bytes)) return 'JPEG'
  if (tag(bytes, 0) === 'RIFF' && tag(bytes, 8) === 'WEBP') return 'WebP'
  return isAvif(bytes) ? 'AVIF' : null
}

/** ftyp の主ブランドか互換ブランドに avif / avis があるか */
function isAvif(bytes: Uint8Array): boolean {
  if (bytes.length < 16 || !equal(bytes.subarray(4, 8), ascii('ftyp'))) return false
  const size = view(bytes).getUint32(0)
  if (size < 16 || size > Math.min(bytes.length, 1024)) return false
  for (let at = 8; at + 4 <= size; at += 4) {
    // 12 バイト目からの 4 バイトは版の番号
    if (at !== 12 && /^avi[fs]$/.test(tag(bytes, at))) return true
  }
  return false
}

function broken(format: ImageFormat, reason = 'データが壊れています'): StegoError {
  return new StegoError('unsupported', `${format} を処理できません: ${reason}`)
}

/**
 * JPEG のマーカーをたどって寸法を返す。エントロピー符号の中身は調べない。
 * セグメントと走査の数の上限は、ファイルモードと同じにする。
 */
function walkJpeg(bytes: Uint8Array): ImageSize | null {
  const data = view(bytes)
  let size: ImageSize | null = null
  let segments = 0
  let scans = 0
  let at = 2
  while (at + 4 <= bytes.length) {
    if (bytes[at] !== 0xff) throw broken('JPEG')
    const marker = bytes[at + 1]
    if (marker === 0xff) {
      at++
      continue
    }
    if (marker === 0xd9) return size
    const length = data.getUint16(at + 2)
    if (length < 2) throw broken('JPEG')
    if (((marker >= 0xe0 && marker <= 0xef) || marker === 0xfe) && ++segments > MAX_JPEG_SEGMENTS) {
      throw broken('JPEG', 'セグメントが多すぎます')
    }
    const isFrame = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
    if (isFrame) {
      if (size !== null || at + 9 > bytes.length) throw broken('JPEG')
      size = { width: data.getUint16(at + 7), height: data.getUint16(at + 5) }
    }
    at += 2 + length
    if (marker !== 0xda) continue
    if (++scans > MAX_JPEG_SCANS) throw broken('JPEG', '走査が多すぎます')
    // 次のマーカーまで進む。0xFF00 はデータ、RSTn は走査の途中
    while (at + 1 < bytes.length) {
      at = bytes.indexOf(0xff, at)
      if (at < 0) return size
      // マーカーの前には、埋め草の 0xFF がいくつあってもよい
      while (bytes[at + 1] === 0xff) at++
      const next = bytes[at + 1]
      if (next !== 0 && !(next >= 0xd0 && next <= 0xd7)) break
      at += 2
    }
  }
  return size
}

function webpSize(bytes: Uint8Array): ImageSize | null {
  if (bytes.length < 30) return null
  const data = view(bytes)
  const u24 = (at: number) => data.getUint16(at, true) | (bytes[at + 2] << 16)
  const kind = tag(bytes, 12)
  if (kind === 'VP8X') return { width: u24(24) + 1, height: u24(27) + 1 }
  if (kind === 'VP8 ') return { width: data.getUint16(26, true) & 0x3fff, height: data.getUint16(28, true) & 0x3fff }
  if (kind !== 'VP8L') return null
  const packed = data.getUint32(21, true)
  return { width: (packed & 0x3fff) + 1, height: ((packed >>> 14) & 0x3fff) + 1 }
}

/** ISO BMFF のボックスを順に読む。長さが範囲に収まらないところで止める */
function* boxes(bytes: Uint8Array): Generator<{ type: string; body: Uint8Array }> {
  const data = view(bytes)
  for (let at = 0; at + 8 <= bytes.length; ) {
    let length = data.getUint32(at)
    let header = 8
    if (length === 1 && at + 16 <= bytes.length) {
      length = Number(data.getBigUint64(at + 8))
      header = 16
    } else if (length === 0) {
      length = bytes.length - at
    }
    if (length < header || at + length > bytes.length) return
    yield { type: tag(bytes, at + 4), body: bytes.subarray(at + header, at + length) }
    at += length
  }
}

function box(bytes: Uint8Array | undefined, type: string): Uint8Array | undefined {
  if (bytes !== undefined) for (const found of boxes(bytes)) if (found.type === type) return found.body
  return undefined
}

/** meta/iprp/ipco にある ispe(画像の寸法)のうち最大のもの */
function avifSize(bytes: Uint8Array): ImageSize | null {
  // meta と ispe は、中身の前に版とフラグの 4 バイトがある
  const properties = box(box(box(bytes, 'meta')?.subarray(4), 'iprp'), 'ipco')
  if (properties === undefined) return null
  let largest: ImageSize | null = null
  for (const { type, body } of boxes(properties)) {
    if (type !== 'ispe' || body.length < 12) continue
    const size = { width: view(body).getUint32(4), height: view(body).getUint32(8) }
    if (largest === null || size.width * size.height > largest.width * largest.height) largest = size
  }
  return largest
}

/** ヘッダーに書かれた寸法。わからなければ null */
function headerSize(bytes: Uint8Array, format: ImageFormat): ImageSize | null {
  if (format === 'JPEG') return walkJpeg(bytes)
  if (format === 'WebP') return webpSize(bytes)
  if (format === 'AVIF') return avifSize(bytes)
  return bytes.length < 24 ? null : { width: view(bytes).getUint32(16), height: view(bytes).getUint32(20) }
}

function checkPixels({ width, height }: ImageSize): void {
  if (width * height > MAX_PIXELS) {
    throw new StegoError('limit', `画像が大きすぎます(${width}×${height}、上限 ${MAX_PIXELS.toLocaleString('en-US')} 画素)`)
  }
}

/** 外部の復号器に渡してよいかを調べる。PNG はチャンクの CRC まで、JPEG はマーカーの構造まで見る */
export function checkBeforeDecoding(bytes: Uint8Array, format: ImageFormat): void {
  if (format === 'PNG') readChunks(bytes)
  const size = headerSize(bytes, format)
  if (size === null || size.width === 0 || size.height === 0) throw broken(format, '寸法を読み取れません')
  checkPixels(size)
}

/** 先頭部分だけから寸法を調べ、表示用に復号してよい大きさかを返す。わからなければ false */
export function isSafeToPreview(head: Uint8Array): boolean {
  try {
    const format = detectFormat(head)
    const size = format === null ? null : headerSize(head, format)
    if (size === null) return false
    checkPixels(size)
    return true
  } catch {
    return false
  }
}
