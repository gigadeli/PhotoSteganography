import {
  checkMemory,
  FORMAT_JPEG,
  PROVENANCE_REJECTED,
  ROUTINE_NOTICES,
  type Cover,
  type CoverOptions,
  type Readable,
} from '../cover.ts'
import type { Stream } from '../crypto.ts'
import { ascii, concat, join, view } from '../bytes.ts'
import { StegoError } from '../errors.ts'
import { colorExif, decodeXmp, exifNotices, MAX_XMP_BYTES, xmpHasProvenance } from '../exif.ts'
import { decodeJpeg, type JpegComponent, type JpegImage, type JpegSegment } from './codec.ts'
import { checkElementCount } from '../layout.ts'
import type { RawElements } from '../override.ts'
import { uerdScale } from './cost-uerd.ts'
import { checkEncodable, encodeJpeg, hasSignature } from './encode.ts'

/** 1 ブロックあたりの要素数(ジグザグ 1〜63) */
const PER_BLOCK = 63

/** AC 係数が 1 個以上非ゼロの実ブロック。`starts` は成分の係数配列での先頭位置 */
interface ActiveBlocks {
  component: JpegComponent
  starts: Uint32Array
}

/** 成分は SOF の順、ブロックは行優先(§5.2) */
function activeBlocks({ components }: JpegImage): ActiveBlocks[] {
  return components.map((component) => {
    const { coefficients, columns, rows, stride } = component
    const starts = new Uint32Array(columns * rows)
    let count = 0
    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < columns; x++) {
        const at = (y * stride + x) * 64
        for (let k = 1; k < 64; k++) {
          if (coefficients[at + k] === 0) continue
          starts[count++] = at
          break
        }
      }
    }
    return { component, starts: starts.subarray(0, count) }
  })
}

function readParity(blocks: ActiveBlocks[]): Uint8Array {
  const n = blocks.reduce((sum, b) => sum + b.starts.length, 0) * PER_BLOCK
  checkElementCount(n)
  const parity = new Uint8Array(n)
  let i = 0
  for (const { component, starts } of blocks) {
    // 偶奇は abs(係数) mod 2。2 の補数なので最下位ビットと等しい
    for (const at of starts) for (let k = 1; k < 64; k++) parity[i++] = component.coefficients[at + k] & 1
  }
  return parity
}

/**
 * オーバーライドの対象は、実ブロックすべての AC 係数。
 * ゼロだけのブロックも使うので、埋め込みで対象が変わることはない。
 */
function rawCoefficients(components: JpegComponent[]): RawElements {
  const starts = [0]
  const scales = new Map<number, number>()
  for (const { columns, rows, quant } of components) {
    starts.push(starts.at(-1)! + columns * rows * PER_BLOCK)
    for (let k = 1; k < 64; k++) scales.set(quant[k], (scales.get(quant[k]) ?? 0) + columns * rows)
  }
  /** 直前に調べた要素の、成分、ジグザグ順、係数配列での位置 */
  let component = components[0]
  let k = 1
  let at = 0
  const locate = (element: number) => {
    let c = 0
    while (element >= starts[c + 1]) c++
    component = components[c]
    const inside = element - starts[c]
    const block = Math.floor(inside / PER_BLOCK)
    k = inside - block * PER_BLOCK + 1
    const y = Math.floor(block / component.columns)
    at = (y * component.stride + block - y * component.columns) * 64 + k
  }
  return {
    format: FORMAT_JPEG,
    count: starts.at(-1)!,
    // ベースラインで書ける範囲
    min: -1023,
    max: 1023,
    read(element) {
      locate(element)
      return component.coefficients[at]
    },
    write(element, value) {
      locate(element)
      component.coefficients[at] = value
    },
    scale(element) {
      locate(element)
      return component.quant[k]
    },
    scales,
  }
}

/** 係数 2 B に、偶奇、置換、抽出の作業領域を加えた、係数 1 個あたりの見積もり */
const READ_BYTES = 12
/** 上に加えて、コスト、変更の列、変更後の係数。自己検証の間も元の画像を持ち続ける */
const EMBED_BYTES = 28

export function readJpegElements(bytes: Uint8Array, maxMemory?: number): Readable {
  const image = decodeJpeg(bytes, (count) => checkMemory(count * READ_BYTES, maxMemory))
  const { width, height, components } = image
  return { format: FORMAT_JPEG, width, height, parity: readParity(activeBlocks(image)), raw: rawCoefficients(components) }
}

export function openJpegCover(bytes: Uint8Array, options: CoverOptions = {}): Cover {
  const image = decodeJpeg(bytes, (count) => checkMemory(count * EMBED_BYTES, options.maxMemory))
  const notices: string[] = []
  const segments = selectSegments(image, options, notices)
  checkEncodable(image)
  if (image.progressive) notices.push(ROUTINE_NOTICES.progressive)

  const blocks = activeBlocks(image)
  const parity = readParity(blocks)
  let nonZero = 0
  for (const { component, starts } of blocks) {
    for (const at of starts) for (let k = 1; k < 64; k++) if (component.coefficients[at + k] !== 0) nonZero++
  }

  return {
    format: FORMAT_JPEG,
    width: image.width,
    height: image.height,
    parity,
    raw: rawCoefficients(image.components),
    bitLimit: Math.floor(0.4 * nonZero),
    bitNotice: Math.floor(0.2 * nonZero),
    notices,
    costs() {
      const costs = new Float32Array(parity.length)
      let i = 0
      for (const { component, starts } of blocks) {
        const scale = uerdScale(component)
        const { stride, columns, quant } = component
        for (const at of starts) {
          const block = at / 64
          const factor = scale[Math.floor(block / stride) * columns + (block % stride)]
          for (let k = 1; k < 64; k++) costs[i++] = quant[k] * factor
        }
      }
      return costs
    },
    write(change, directions) {
      let i = 0
      const components = image.components.map((component, c) => {
        const coefficients = component.coefficients.slice()
        for (const at of blocks[c].starts) {
          changeBlock(coefficients, at, change, i, directions)
          i += PER_BLOCK
        }
        return { ...component, coefficients }
      })
      return encodeJpeg({ ...image, components }, segments)
    },
    async writeRaw(fill) {
      const components = image.components.map((component) => ({ ...component, coefficients: component.coefficients.slice() }))
      await fill(rawCoefficients(components))
      return encodeJpeg({ ...image, components }, segments)
    },
  }
}

/**
 * 1 ブロックの係数を変更する。
 *
 * ブロックの最初の非ゼロ係数は、0 にすると active でなくなりうるので、±1 なら外側へ動かす。
 * これで、埋め込みの前後で対象のブロックが一致する(§5.2)。
 */
export function changeBlock(
  coefficients: Int16Array,
  at: number,
  change: Uint8Array,
  element: number,
  directions: Stream,
): void {
  let guarded = false
  for (let k = 1; k < 64; k++) {
    const value = coefficients[at + k]
    const isGuard = !guarded && value !== 0
    if (isGuard) guarded = true
    if (change[element + k - 1] === 0) continue
    let step = (directions.next() & 1) === 0 ? -1 : 1
    if (isGuard && Math.abs(value) === 1) step = value
    else if (Math.abs(value) === 1023) step = -Math.sign(value)
    coefficients[at + k] = value + step
  }
}

const EXIF = 'Exif\0\0'
const XMP = 'http://ns.adobe.com/xap/1.0/\0'
const XMP_EXTENSION = 'http://ns.adobe.com/xmp/extension/\0'
const ICC = 'ICC_PROFILE\0'

/** ゲインマップ、動画、埋め込み画像の一覧を記述する XMP */
const EXTRAS_IN_XMP = /hdrgm:|hdr-gain-map|HDRGainMap|GContainer|photos\/1\.0\/container|MotionPhoto|MicroVideo/i

/** 標準 XMP が参照する拡張 XMP の GUID。属性でも要素でも書ける */
const EXTENSION_REFERENCE =
  /HasExtendedXMP\s*=\s*["']\s*([0-9A-Fa-f]{32})\s*["']|HasExtendedXMP(?:\s[^>]*)?>\s*([0-9A-Fa-f]{32})\s*</g
/** 閉じタグを除く、参照の書き出し */
const EXTENSION_MENTION = /(?<!<\/(?:[\w.-]+:)?)HasExtendedXMP/g

/**
 * 標準 XMP と、分割された拡張 XMP の本文。読めないものがあれば null を含める。
 *
 * 拡張 XMP の各セグメントは、GUID(32 B)、全長(u32)、位置(u32)、断片の順に並ぶ。
 * 断片の境目で語が切れるので、つなぎ直してから調べる必要がある。
 */
function readXmp(segments: JpegSegment[]): (string | null)[] {
  const texts = segments.filter((s) => hasSignature(s, 0xe1, XMP)).map((s) => decodeXmp(s.data.subarray(XMP.length)))
  const extensions = new Map<string, { length: number; parts: { offset: number; data: Uint8Array }[] }>()
  for (const s of segments) {
    if (!hasSignature(s, 0xe1, XMP_EXTENSION)) continue
    const body = s.data.subarray(XMP_EXTENSION.length)
    if (body.length <= 40) return [...texts, null]
    const id = String.fromCharCode(...body.subarray(0, 32)).toUpperCase()
    const length = view(body).getUint32(32)
    const extension = extensions.get(id) ?? { length, parts: [] }
    if (extension.length !== length || length > MAX_XMP_BYTES) return [...texts, null]
    extension.parts.push({ offset: view(body).getUint32(36), data: body.subarray(40) })
    extensions.set(id, extension)
  }
  // 参照された拡張 XMP がなければ、失われた部分に来歴があったかもしれない
  for (const text of [...texts]) {
    if (text === null) continue
    const ids = [...text.matchAll(EXTENSION_REFERENCE)].map((match) => (match[1] ?? match[2]).toUpperCase())
    const mentions = text.match(EXTENSION_MENTION)?.length ?? 0
    if (ids.length !== mentions || ids.some((id) => !extensions.has(id))) return [...texts, null]
  }
  for (const { length, parts } of extensions.values()) {
    parts.sort((a, b) => a.offset - b.offset)
    let end = 0
    for (const { offset, data } of parts) {
      if (offset !== end) return [...texts, null]
      end += data.length
    }
    texts.push(end === length ? decodeXmp(join(parts.map((part) => part.data))) : null)
  }
  return texts
}

/** §4 の規則に従って、出力に残す APPn と COM を選ぶ */
function selectSegments(image: JpegImage, options: CoverOptions, notices: string[]): JpegSegment[] {
  const isXmp = (s: JpegSegment) => hasSignature(s, 0xe1, XMP) || hasSignature(s, 0xe1, XMP_EXTENSION)
  const xmp = readXmp(image.segments)
  let segments = image.segments

  // 来歴の判定は、ほかのどの除去よりも先に行う
  const isJumbf = (s: JpegSegment) => hasSignature(s, 0xeb, 'JP')
  const manifest = join(segments.filter(isJumbf).map((s) => s.data))
  const inManifest = new TextDecoder('latin1').decode(manifest).includes('c2pa')
  const inXmp = xmp.some(xmpHasProvenance)
  if (inManifest || inXmp) {
    if (!options.discardProvenance) throw new StegoError('unsupported', PROVENANCE_REJECTED)
    segments = segments.filter((s) => !(inManifest && isJumbf(s)) && !(inXmp && isXmp(s)))
    notices.push('C2PA の来歴情報を削除しました')
  }

  const isMpf = (s: JpegSegment) => hasSignature(s, 0xe2, 'MPF\0')
  const isGainMap = (s: JpegSegment) => hasSignature(s, 0xe2, 'urn:iso:std:iso:ts:21496:-1\0')
  const extras: string[] = []
  if (segments.some(isMpf)) extras.push('複数画像の一覧(MPF)')
  if (segments.some(isGainMap)) extras.push('HDR のゲインマップ')
  const inExtrasXmp = xmp.some((text) => text !== null && EXTRAS_IN_XMP.test(text))
  if (inExtrasXmp) extras.push('ゲインマップや動画の情報(XMP)')
  // 0 で埋めただけの領域は、副画像や動画ではない
  if (image.trailing.some((byte) => byte !== 0)) {
    extras.push(`末尾の副画像や動画(${image.trailing.length.toLocaleString('en-US')} バイト)`)
  }
  if (extras.length > 0) {
    if (!options.stripExtras) {
      throw new StegoError(
        'unsupported',
        `主画像以外のデータがあります: ${extras.join('、')}。捨ててよければ --strip-extras を指定してください`,
      )
    }
    segments = segments.filter((s) => !isMpf(s) && !isGainMap(s) && !(inExtrasXmp && isXmp(s)))
    notices.push(`次のデータを削除しました: ${extras.join('、')}`)
  }

  const isExif = (s: JpegSegment) => hasSignature(s, 0xe1, EXIF)
  if (!options.stripMetadata) {
    for (const s of segments) if (isExif(s)) notices.push(...exifNotices(s.data.subarray(EXIF.length)))
    return segments
  }

  // JFIF、ICC、Adobe(色変換の指定)と、EXIF のうち表示方向と色空間だけを残す
  const kept: JpegSegment[] = []
  for (const s of segments) {
    if (hasSignature(s, 0xe0, 'JFIF\0') && s.data.length >= 14) {
      const data = new Uint8Array(s.data.subarray(0, 14))
      data.fill(0, 12) // サムネイルの寸法
      kept.push({ marker: s.marker, data })
    } else if (hasSignature(s, 0xe2, ICC) || hasSignature(s, 0xee, 'Adobe')) {
      kept.push(s)
    } else if (isExif(s)) {
      const minimal = colorExif(s.data.subarray(EXIF.length))
      if (minimal !== null) kept.push({ marker: s.marker, data: concat(ascii(EXIF), minimal) })
    }
  }
  if (kept.length < segments.length) notices.push('表示に必要なもの以外のメタデータを削除しました')
  return kept
}
