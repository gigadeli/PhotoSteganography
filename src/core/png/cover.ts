import {
  checkMemory,
  FORMAT_PNG,
  PROVENANCE_REJECTED,
  ROUTINE_NOTICES,
  type Cover,
  type CoverOptions,
  type Readable,
} from '../cover.ts'
import type { Stream } from '../crypto.ts'
import { StegoError } from '../errors.ts'
import { colorExif, decodeXmp, exifNotices, MAX_XMP_BYTES, xmpHasProvenance } from '../exif.ts'
import { inflateZlib } from '../inflate.ts'
import { checkElementCount } from '../layout.ts'
import type { RawElements } from '../override.ts'
import { hillCost } from './cost-hill.ts'
import { decodePixels, encodePng, isPlain, parsePng, pixelLength, type PngChunk, type PngFile } from './codec.ts'

/** 色の解釈と表示に関わるチャンク。画素を ±1 しても意味が変わらない */
const DISPLAY_CHUNKS = new Set(['gAMA', 'cHRM', 'sRGB', 'iCCP', 'cICP', 'mDCV', 'cLLI', 'sBIT', 'pHYs', 'bKGD'])
/** 中身の形が色の種類によって違うもの。RGB / RGBA に展開した出力には引き継げない */
const COLOR_TYPE_CHUNKS = new Set(['PLTE', 'sBIT', 'bKGD', 'hIST'])

/** 要素番号からサンプル位置への対応。`null` は恒等 */
type SampleMap = Uint32Array | null

/** 要素は R→G→B の順。RGBA では A = 0 の画素を除く(§5.1) */
function mapSamples(pixels: Uint8Array, channels: number): SampleMap {
  if (channels === 3) return null
  let visible = 0
  for (let i = 3; i < pixels.length; i += 4) if (pixels[i] !== 0) visible++
  checkElementCount(visible * 3)
  const map = new Uint32Array(visible * 3)
  for (let i = 0, k = 0; i < pixels.length; i += 4) {
    if (pixels[i + 3] === 0) continue
    map[k++] = i
    map[k++] = i + 1
    map[k++] = i + 2
  }
  return map
}

function readParity(pixels: Uint8Array, map: SampleMap): Uint8Array {
  const parity = new Uint8Array(map === null ? pixels.length : map.length)
  if (map === null) for (let i = 0; i < parity.length; i++) parity[i] = pixels[i] & 1
  else for (let i = 0; i < parity.length; i++) parity[i] = pixels[map[i]] & 1
  return parity
}

function rawSamples(pixels: Uint8Array, map: SampleMap): RawElements {
  const count = map === null ? pixels.length : map.length
  const at = (element: number) => (map === null ? element : map[element])
  return {
    format: FORMAT_PNG,
    count,
    min: 0,
    max: 255,
    read: (element) => pixels[at(element)],
    write(element, value) {
      pixels[at(element)] = value
    },
    scale: () => 1,
    scales: new Map([[1, count]]),
  }
}

/** 画素を展開する前に、寸法だけでわかる上限を調べる */
function checkSize(file: PngFile, bytesPerSample: number, maxMemory?: number): void {
  if (file.channels === 3) checkElementCount(file.width * file.height * 3)
  // HILL は行ごとの作業領域を持つので、横に長い画像では幅の分も効く
  checkMemory(pixelLength(file) * bytesPerSample + file.width * 128 + file.data.length * 2, maxMemory)
}

/** 展開した行と画素で 2 B、要素への対応で 4 B、偶奇で 1 B。その後に置換と抽出の作業領域を使う */
const READ_BYTES = 10
/** 上に加えて、コスト 4 B、平坦さと変更の列、透明部分を埋めた画素、出力の画素と符号化。自己検証の間も元の画像を持ち続ける */
const EMBED_BYTES = 24

/** 上下左右とまったく同じ値のサンプルに掛ける倍率 */
const FLAT_PENALTY = 30

/**
 * 完全に透明な画素の色を、同じ行の見える画素の色で埋めた写しを返す。
 * 見えない色が、コストや目安の計算に影響しないようにする。透明な画素がなければ元のまま返す。
 */
function fillTransparent(pixels: Uint8Array, width: number, height: number, channels: number): Uint8Array {
  if (channels === 3) return pixels
  let transparent = false
  for (let i = 3; i < pixels.length && !transparent; i += 4) transparent = pixels[i] === 0
  if (!transparent) return pixels

  const filled = pixels.slice()
  const stride = width * 4
  let source = new Uint8Array(3)
  for (let y = 0; y < height; y++) {
    const row = y * stride
    // 行の先頭が透明なら、その行で最初に見える色から始める。なければ直前の色を続ける
    for (let x = 0; x < width; x++) {
      if (pixels[row + x * 4 + 3] === 0) continue
      source = pixels.slice(row + x * 4, row + x * 4 + 3)
      break
    }
    for (let at = row; at < row + stride; at += 4) {
      if (pixels[at + 3] !== 0) source.set(pixels.subarray(at, at + 3))
      else filled.set(source, at)
    }
  }
  return filled
}

/**
 * 上下左右と同じ値のサンプルを 1 とする。隣が完全に透明なら、差がないものとして扱う。
 *
 * べた塗りの中の ±1 は、周りと違うだけで変更とわかり、PNG の圧縮も効きにくくする。
 * HILL は広い範囲で平均するので、輪郭のそばのべた塗りを安いとみなしてしまう。
 */
function findFlat(pixels: Uint8Array, width: number, height: number, channels: number): Uint8Array {
  const flat = new Uint8Array(pixels.length)
  const stride = width * channels
  /** 画素の先頭 `at` から `step` だけ離れた隣までの距離。見えない隣は、自分自身で代える */
  const neighbor = (at: number, step: number) => (channels === 4 && pixels[at + step + 3] === 0 ? 0 : step)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const start = y * stride + x * channels
      const left = x > 0 ? neighbor(start, -channels) : 0
      const right = x < width - 1 ? neighbor(start, channels) : 0
      const up = y > 0 ? neighbor(start, -stride) : 0
      const down = y < height - 1 ? neighbor(start, stride) : 0
      for (let at = start; at < start + 3; at++) {
        const v = pixels[at]
        const same = pixels[at + left] === v && pixels[at + right] === v && pixels[at + up] === v && pixels[at + down] === v
        flat[at] = same ? 1 : 0
      }
    }
  }
  return flat
}

export function readPngElements(bytes: Uint8Array, maxMemory?: number): Readable {
  const file = parsePng(bytes)
  checkSize(file, READ_BYTES, maxMemory)
  const pixels = decodePixels(file)
  const map = mapSamples(pixels, file.channels)
  return { format: FORMAT_PNG, width: file.width, height: file.height, parity: readParity(pixels, map), raw: rawSamples(pixels, map) }
}

export function openPngCover(bytes: Uint8Array, options: CoverOptions = {}): Cover {
  const file = parsePng(bytes)
  const notices: string[] = []
  const { beforeData, afterData } = selectChunks(file, options, notices)
  checkSize(file, EMBED_BYTES, options.maxMemory)

  const { width, height, channels } = file
  const pixels = decodePixels(file)
  const map = mapSamples(pixels, channels)
  const parity = readParity(pixels, map)
  const n = parity.length
  const flat = findFlat(pixels, width, height, channels)
  let textured = 0
  for (let i = 0; i < n; i++) textured += flat[map === null ? i : map[i]] ^ 1

  return {
    format: FORMAT_PNG,
    width,
    height,
    parity,
    raw: rawSamples(pixels, map),
    bitLimit: Math.floor(0.5 * n),
    // べた塗りの多い画像では、模様のある部分に収まる量を目安にする
    bitNotice: Math.floor(Math.min(0.1 * n, 0.25 * textured)),
    notices,
    costs() {
      const costs = new Float32Array(n)
      const visible = fillTransparent(pixels, width, height, channels)
      for (let c = 0; c < 3; c++) {
        const plane = hillCost(visible, width, height, channels, c)
        if (map === null) for (let i = 0; i < plane.length; i++) costs[i * 3 + c] = plane[i]
        else for (let i = c; i < n; i += 3) costs[i] = plane[map[i] >> 2]
      }
      for (let i = 0; i < n; i++) if (flat[map === null ? i : map[i]] === 1) costs[i] *= FLAT_PENALTY
      return costs
    },
    write(change: Uint8Array, directions: Stream) {
      const output = pixels.slice()
      for (let i = 0; i < n; i++) {
        if (change[i] === 0) continue
        const at = map === null ? i : map[i]
        const value = output[at]
        if (value === 0) output[at] = 1
        else if (value === 255) output[at] = 254
        else output[at] = value + ((directions.next() & 1) === 0 ? -1 : 1)
      }
      return encodePng({ width, height, channels, beforeData, afterData, pixels: output })
    },
    async writeRaw(fill) {
      const output = pixels.slice()
      await fill(rawSamples(output, map))
      return encodePng({ width, height, channels, beforeData, afterData, pixels: output })
    },
  }
}

/** §4 の規則に従って、出力に残すチャンクを選ぶ */
function selectChunks(
  file: PngFile,
  options: CoverOptions,
  notices: string[],
): { beforeData: PngChunk[]; afterData: PngChunk[] } {
  const all = [...file.beforeData, ...file.afterData]

  // 来歴の判定は、ほかのどの除去よりも先に行う
  const provenance = new Set(all.filter((chunk) => chunk.type === 'caBX' || xmpHasProvenance(xmpText(chunk))))
  if (provenance.size > 0) {
    if (!options.discardProvenance) throw new StegoError('unsupported', PROVENANCE_REJECTED)
    notices.push('C2PA の来歴情報を削除しました')
  }
  if (file.trailing > 0) {
    if (!options.stripExtras) {
      throw new StegoError(
        'unsupported',
        `PNG の末尾に ${file.trailing} バイトの余分なデータがあります。捨ててよければ --strip-extras を指定してください`,
      )
    }
    notices.push(`PNG の末尾にあった ${file.trailing} バイトを削除しました`)
  }

  const expanded = !isPlain(file)
  const isGray = file.encoding.color === 0 || file.encoding.color === 4
  if (expanded) notices.push(ROUTINE_NOTICES.expanded)
  const removed = new Set<string>()
  const keep = (chunk: PngChunk): boolean => {
    if (provenance.has(chunk)) return false
    if (expanded && COLOR_TYPE_CHUNKS.has(chunk.type)) return false
    if (isGray && chunk.type === 'iCCP') {
      removed.add('iCCP(グレースケール用)')
      return false
    }
    if (chunk.type === 'PLTE' || DISPLAY_CHUNKS.has(chunk.type)) return true
    const safeToCopy = /[a-z]$/.test(chunk.type)
    if (safeToCopy && !options.stripMetadata) return true
    removed.add(chunk.type)
    return false
  }
  const beforeData = file.beforeData.filter(keep)
  const afterData = file.afterData.filter(keep)
  if (removed.size > 0) notices.push(`次のチャンクを削除しました: ${[...removed].join(', ')}`)

  const exif = all.find((chunk) => chunk.type === 'eXIf')
  if (exif !== undefined) {
    if (!options.stripMetadata) notices.push(...exifNotices(exif.data))
    else {
      const minimal = colorExif(exif.data)
      if (minimal !== null) beforeData.push({ type: 'eXIf', data: minimal })
    }
  }
  return { beforeData, afterData }
}

const XMP_KEYWORD = 'XML:com.adobe.xmp'

/**
 * iTXt に入った XMP の本文。XMP でなければ空文字列。
 * 読めない XMP は、来歴がないとは言い切れないので null にする。
 */
function xmpText({ type, data }: PngChunk): string | null {
  if (type !== 'iTXt') return ''
  const keywordEnd = data.indexOf(0)
  if (keywordEnd < 1 || keywordEnd > 79) return ''
  if (String.fromCharCode(...data.subarray(0, keywordEnd)) !== XMP_KEYWORD) return ''
  const languageEnd = data.indexOf(0, keywordEnd + 3)
  const translatedEnd = languageEnd < 0 ? -1 : data.indexOf(0, languageEnd + 1)
  if (translatedEnd < 0) return null
  const body = data.subarray(translatedEnd + 1)
  if (data[keywordEnd + 1] === 0) return decodeXmp(body)
  try {
    return decodeXmp(inflateZlib(body, MAX_XMP_BYTES, false))
  } catch {
    return null
  }
}
