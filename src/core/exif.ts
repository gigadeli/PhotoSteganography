import { ascii, concat, u16le, u32le, view } from './bytes.ts'

export interface ExifSummary {
  /** 1〜8。記載がない、または不正なら 1 */
  orientation: number
  /** 色空間(1 = sRGB、0xFFFF = 未校正)。記載がなければ 0 */
  colorSpace: number
  /** 互換性の識別子。`R03` は Adobe RGB を意味する */
  interoperability: string
  hasGps: boolean
  hasThumbnail: boolean
}

const TAG_ORIENTATION = 0x0112
const TAG_EXIF_IFD = 0x8769
const TAG_GPS_IFD = 0x8825
const TAG_COLOR_SPACE = 0xa001
const TAG_INTEROP_IFD = 0xa005
const TAG_INTEROP_INDEX = 0x0001

const TYPE_ASCII = 2
const TYPE_SHORT = 3
const TYPE_LONG = 4

/** TIFF 形式の EXIF 本体(`Exif\0\0` を除いた部分)から、必要な項目だけを読む。壊れていれば読めた所まで */
export function readExif(tiff: Uint8Array): ExifSummary {
  const summary: ExifSummary = {
    orientation: 1,
    colorSpace: 0,
    interoperability: '',
    hasGps: false,
    hasThumbnail: false,
  }
  if (tiff.length < 8) return summary
  const data = view(tiff)
  const order = data.getUint16(0)
  if (order !== 0x4949 && order !== 0x4d4d) return summary
  const little = order === 0x4949
  if (data.getUint16(2, little) !== 42) return summary

  /** 項目ごとに、番号、型、値の位置を渡す。次の IFD の位置を返す */
  const readIfd = (start: number, visit: (tag: number, type: number, at: number) => void): number => {
    if (start + 2 > tiff.length) return 0
    const count = data.getUint16(start, little)
    for (let i = 0; i < count; i++) {
      const entry = start + 2 + i * 12
      if (entry + 12 > tiff.length) return 0
      visit(data.getUint16(entry, little), data.getUint16(entry + 2, little), entry + 8)
    }
    const next = start + 2 + count * 12
    return next + 4 <= tiff.length ? data.getUint32(next, little) : 0
  }

  // 同じ表を何度も指す細工で処理が膨らまないよう、下位の表はそれぞれ一度だけ読む
  let exifSeen = false
  let interopSeen = false
  const second = readIfd(data.getUint32(4, little), (tag, type, at) => {
    if (tag === TAG_GPS_IFD) summary.hasGps = true
    if (tag === TAG_ORIENTATION && type === TYPE_SHORT) {
      const value = data.getUint16(at, little)
      if (value >= 1 && value <= 8) summary.orientation = value
    }
    if (tag !== TAG_EXIF_IFD || exifSeen) return
    exifSeen = true
    readIfd(data.getUint32(at, little), (exifTag, exifType, exifAt) => {
      if (exifTag === TAG_COLOR_SPACE && exifType === TYPE_SHORT) summary.colorSpace = data.getUint16(exifAt, little)
      if (exifTag !== TAG_INTEROP_IFD || interopSeen) return
      interopSeen = true
      readIfd(data.getUint32(exifAt, little), (interopTag, interopType, interopAt) => {
        if (interopTag !== TAG_INTEROP_INDEX || interopType !== TYPE_ASCII) return
        const index = String.fromCharCode(...tiff.subarray(interopAt, interopAt + 3))
        if (/^R\d\d$/.test(index)) summary.interoperability = index
      })
    })
  })
  summary.hasThumbnail = second !== 0
  return summary
}

/** 表示方向と色空間だけを持つ最小の EXIF 本体。残すものがなければ null */
export function colorExif(tiff: Uint8Array): Uint8Array | null {
  const { orientation, colorSpace, interoperability } = readExif(tiff)
  if (orientation === 1 && colorSpace === 0) return null

  const short = (tag: number, value: number) => concat(u16le(tag), u16le(TYPE_SHORT), u32le(1), u16le(value), u16le(0))
  const pointer = (tag: number, at: number) => concat(u16le(tag), u16le(TYPE_LONG), u32le(1), u32le(at))
  const ifd = (...entries: Uint8Array[]) => concat(u16le(entries.length), ...entries, u32le(0))
  const header = concat(ascii('II'), u16le(42), u32le(8))
  if (colorSpace === 0) return concat(header, ifd(short(TAG_ORIENTATION, orientation)))

  // IFD の長さは 2 + 12 * 項目数 + 4
  const exifAt = 8 + 30
  const first = ifd(short(TAG_ORIENTATION, orientation), pointer(TAG_EXIF_IFD, exifAt))
  if (interoperability === '') return concat(header, first, ifd(short(TAG_COLOR_SPACE, colorSpace)))
  const exif = ifd(short(TAG_COLOR_SPACE, colorSpace), pointer(TAG_INTEROP_IFD, exifAt + 30))
  const index = concat(u16le(TAG_INTEROP_INDEX), u16le(TYPE_ASCII), u32le(4), ascii(`${interoperability}\0`))
  return concat(header, first, exif, ifd(index))
}

/** 残るメタデータについての通知。なければ空 */
export function exifNotices(tiff: Uint8Array): string[] {
  const { hasGps, hasThumbnail } = readExif(tiff)
  const notices: string[] = []
  if (hasGps) notices.push('EXIF の位置情報(GPS)が出力にも残ります。除くには --strip-metadata を使ってください')
  if (hasThumbnail) notices.push('EXIF のサムネイル(元画像の縮小版)が出力にも残ります。除くには --strip-metadata を使ってください')
  return notices
}

/** XMP として現実的な大きさの上限 */
export const MAX_XMP_BYTES = 16 * 1024 ** 2

/** XMP の本文を厳密な UTF-8 として読む。読めなければ null(UTF-16 は U+0000 を含むことでわかる) */
export function decodeXmp(body: Uint8Array): string | null {
  if (body.length > MAX_XMP_BYTES) return null
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(body)
    return text.includes('\0') ? null : text
  } catch {
    return null
  }
}

/** 名前空間の接頭辞は変えられるので、`dcterms:` は前提にしない */
const PROVENANCE_IN_XMP = /provenance|contentauth|c2pa/i

/**
 * XMP が C2PA の来歴(外部マニフェストへの参照を含む)を指しているか。
 * 来歴を黙って捨てないよう、疑わしいもの(読めない場合は null)は来歴があるとみなす。
 */
export function xmpHasProvenance(xmp: string | null): boolean {
  return xmp === null || PROVENANCE_IN_XMP.test(xmp)
}
