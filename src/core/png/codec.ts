import { zlibSync } from 'fflate'
import { ascii, concat, equal, join, view } from '../bytes.ts'
import { StegoError } from '../errors.ts'
import { inflateZlib } from '../inflate.ts'

export const PNG_SIGNATURE = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)

export interface PngChunk {
  type: string
  data: Uint8Array
}

/** ファイルに書かれた画素の形。8bit の RGB / RGBA 以外は、展開して扱う */
export interface PngEncoding {
  /** 0 = グレー、2 = RGB、3 = パレット、4 = グレー + アルファ、6 = RGBA */
  color: number
  depth: number
  palette: Uint8Array
  /** tRNS の中身。なければ空 */
  transparency: Uint8Array
}

/** 画素を復号する前の PNG。IDAT は連結済み */
export interface PngFile {
  width: number
  height: number
  /** 展開後の形。3 = RGB、4 = RGBA */
  channels: 3 | 4
  encoding: PngEncoding
  beforeData: PngChunk[]
  afterData: PngChunk[]
  data: Uint8Array
  /** IEND の後に続くバイト数 */
  trailing: number
}

function unsupported(reason: string): StegoError {
  return new StegoError('unsupported', `PNG を処理できません: ${reason}`)
}

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c
})

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 255] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

export function isPng(bytes: Uint8Array): boolean {
  return bytes.length >= 8 && equal(bytes.subarray(0, 8), PNG_SIGNATURE)
}

/** 細切れのチャンクで大量のオブジェクトを作らせないための上限 */
const MAX_DATA_CHUNKS = 200_000
const MAX_OTHER_CHUNKS = 1000

/** チャンクの並びを、長さと CRC を検査しながら読む。IEND の後に続くバイト数も返す */
export function readChunks(bytes: Uint8Array): { chunks: PngChunk[]; trailing: number } {
  if (!isPng(bytes)) throw unsupported('署名がありません')
  const source = view(bytes)
  const chunks: PngChunk[] = []
  const counts = { data: 0, other: 0 }
  let offset = 8
  for (;;) {
    if (offset + 12 > bytes.length) throw unsupported('途中で切れています')
    const length = source.getUint32(offset)
    if (length > 0x7fffffff || offset + 12 + length > bytes.length) throw unsupported('途中で切れています')
    const type = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8))
    if (!/^[A-Za-z]{2}[A-Z][A-Za-z]$/.test(type)) throw unsupported('チャンク名が不正です')
    if (crc32(bytes.subarray(offset + 4, offset + 8 + length)) !== source.getUint32(offset + 8 + length)) {
      throw unsupported(`${type} チャンクが壊れています(CRC 不一致)`)
    }
    counts[type === 'IDAT' ? 'data' : 'other']++
    if (counts.data > MAX_DATA_CHUNKS || counts.other > MAX_OTHER_CHUNKS) throw unsupported('チャンクが多すぎます')
    chunks.push({ type, data: bytes.subarray(offset + 8, offset + 8 + length) })
    offset += 12 + length
    if (type === 'IEND') {
      if (length !== 0) throw unsupported('IEND が不正です')
      return { chunks, trailing: bytes.length - offset }
    }
  }
}

/** チャンク構造を検査して読む。画素はまだ展開しない */
export function parsePng(bytes: Uint8Array): PngFile {
  const { chunks, trailing } = readChunks(bytes)
  const beforeData: PngChunk[] = []
  const afterData: PngChunk[] = []
  const parts: Uint8Array[] = []
  let transparency = new Uint8Array(0)
  if (chunks[0].type !== 'IHDR' || chunks[0].data.length !== 13) throw unsupported('IHDR がありません')
  const header = view(chunks[0].data)

  for (const chunk of chunks.slice(1, -1)) {
    const { type, data } = chunk
    if (type === 'IDAT') {
      if (afterData.length > 0) throw unsupported('IDAT が連続していません')
      parts.push(data)
      continue
    }
    if (type === 'acTL' || type === 'fcTL' || type === 'fdAT') throw unsupported('APNG(動画)には対応していません')
    if (type === 'PLTE') {
      const misplaced = parts.length > 0 || transparency.length > 0 || beforeData.some((other) => other.type === 'PLTE')
      if (misplaced || data.length === 0 || data.length > 768 || data.length % 3 !== 0) throw unsupported('PLTE が不正です')
    } else if (/^[A-Z]/.test(type)) {
      throw unsupported(`未知の必須チャンク ${type} があります`)
    }
    if (type === 'tRNS') {
      // 長さを確かめる前に、大きなデータを抱え込まない
      if (parts.length > 0 || transparency.length > 0 || data.length === 0 || data.length > 256) throw unsupported('tRNS が不正です')
      transparency = new Uint8Array(data)
      continue
    }
    ;(parts.length === 0 ? beforeData : afterData).push(chunk)
  }

  const width = header.getUint32(0)
  const height = header.getUint32(4)
  const depth = header.getUint8(8)
  const color = header.getUint8(9)
  if (width === 0 || height === 0 || width > 0x7fffffff || height > 0x7fffffff) throw unsupported('寸法が不正です')
  if (header.getUint8(10) !== 0 || header.getUint8(11) !== 0) throw unsupported('圧縮またはフィルターの方式が未知です')
  if (SAMPLES[color] === undefined) throw unsupported('色の種類が不正です')
  if (depth === 16) throw unsupported('16bit には対応していません')
  const small = color === 0 || color === 3
  if (depth !== 8 && !(small && (depth === 1 || depth === 2 || depth === 4))) throw unsupported('ビット深度が不正です')
  const palette = beforeData.find((chunk) => chunk.type === 'PLTE')?.data ?? new Uint8Array(0)
  if (color === 3 && palette.length === 0) throw unsupported('PLTE がありません')
  if ((color === 0 || color === 4) && palette.length > 0) throw unsupported('PLTE が不正です')
  if (color === 3 && palette.length > 3 << depth) throw unsupported('PLTE が不正です')
  const longest = [2, 0, 6, palette.length / 3, 0, 0, 0][color]
  if (color === 3 ? transparency.length > longest : transparency.length !== 0 && transparency.length !== longest) {
    throw unsupported('tRNS が不正です')
  }
  // 画素が取りえない値を透明とする指定は、デコーダーによって解釈が分かれる
  if (color !== 3 && transparencyKey(transparency).some((value) => value >= 1 << depth)) throw unsupported('tRNS が不正です')
  if (header.getUint8(12) !== 0) throw unsupported('インターレースには対応していません')
  if (parts.length === 0) throw unsupported('IDAT がありません')

  return {
    width,
    height,
    channels: color >= 4 || transparency.length > 0 ? 4 : 3,
    encoding: { color, depth, palette, transparency },
    beforeData,
    afterData,
    data: parts.length === 1 ? parts[0] : join(parts),
    trailing,
  }
}

/** 1 画素あたりのサンプル数。色の種類の番号で引く */
const SAMPLES: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }

/** tRNS が指定する、透明とみなす色(グレーと RGB の場合)。16 ビットずつ並ぶ */
function transparencyKey(transparency: Uint8Array): number[] {
  return Array.from({ length: transparency.length >> 1 }, (_, i) => (transparency[i * 2] << 8) | transparency[i * 2 + 1])
}

/** 8bit の RGB / RGBA で書かれ、展開しなくてよいか */
export function isPlain({ encoding }: PngFile): boolean {
  return (encoding.color === 2 || encoding.color === 6) && encoding.transparency.length === 0
}

/** 展開後の画素のバイト数 */
export function pixelLength({ width, height, channels }: PngFile): number {
  return width * channels * height
}

/** 画素を R,G,B[,A] の順で返す */
export function decodePixels(file: PngFile): Uint8Array {
  const rows = decodeRows(file)
  return isPlain(file) ? rows : expandPixels(file, rows)
}

/** 圧縮とフィルターを戻す。画素はファイルに書かれた形のまま */
function decodeRows(file: PngFile): Uint8Array {
  const { height, encoding } = file
  const bits = SAMPLES[encoding.color] * encoding.depth
  const stride = Math.ceil((file.width * bits) / 8)
  // フィルターが参照する、1 つ前の画素までのバイト数
  const channels = Math.max(1, bits >> 3)
  let raw: Uint8Array
  try {
    // 各行の先頭に、フィルター番号が 1 バイト付く
    raw = inflateZlib(file.data, (stride + 1) * height)
  } catch {
    throw unsupported('画像データが壊れているか、長さが寸法と合いません')
  }

  const pixels = new Uint8Array(stride * height)
  for (let y = 0; y < height; y++) {
    const from = y * (stride + 1)
    const row = y * stride
    const filter = raw[from]
    const line = raw.subarray(from + 1, from + 1 + stride)
    if (filter === 0) {
      pixels.set(line, row)
      continue
    }
    if (filter > 4) throw unsupported('フィルターの種類が不正です')
    for (let x = 0; x < stride; x++) {
      const left = x >= channels ? pixels[row + x - channels] : 0
      const up = y > 0 ? pixels[row + x - stride] : 0
      const corner = x >= channels && y > 0 ? pixels[row + x - stride - channels] : 0
      let guess: number
      if (filter === 1) guess = left
      else if (filter === 2) guess = up
      else if (filter === 3) guess = (left + up) >> 1
      else guess = paeth(left, up, corner)
      pixels[row + x] = line[x] + guess
    }
  }
  return pixels
}

/** グレースケール、パレット、tRNS による透過を、RGB か RGBA に直す */
function expandPixels({ width, height, channels, encoding }: PngFile, rows: Uint8Array): Uint8Array {
  const { color, depth, palette, transparency } = encoding
  const samples = SAMPLES[color]
  const stride = Math.ceil((width * samples * depth) / 8)
  const largest = (1 << depth) - 1
  const key = transparencyKey(transparency)
  const out = new Uint8Array(width * channels * height)

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const to = (y * width + x) * channels
      const at = y * stride + ((x * samples * depth) >> 3)
      let alpha = 255
      if (color === 2) {
        out.set(rows.subarray(at, at + 3), to)
        if (key.every((v, c) => v === rows[at + c])) alpha = 0
      } else {
        const value = (rows[at] >> (8 - depth - ((x * depth) & 7) * (depth < 8 ? 1 : 0))) & largest
        if (color === 3) {
          if (value * 3 >= palette.length) throw unsupported('パレットの範囲を越える画素があります')
          out.set(palette.subarray(value * 3, value * 3 + 3), to)
          alpha = transparency[value] ?? 255
        } else {
          out.fill((value * 255) / largest, to, to + 3)
          if (color === 4) alpha = rows[at + 1]
          else if (key[0] === value) alpha = 0
        }
      }
      if (channels === 4) out[to + 3] = alpha
    }
  }
  return out
}

function paeth(left: number, up: number, corner: number): number {
  const base = left + up - corner
  const a = Math.abs(base - left)
  const b = Math.abs(base - up)
  const c = Math.abs(base - corner)
  return a <= b && a <= c ? left : b <= c ? up : corner
}

export interface PngParts {
  width: number
  height: number
  channels: 3 | 4
  beforeData: PngChunk[]
  afterData: PngChunk[]
  pixels: Uint8Array
}

export function encodePng(image: PngParts): Uint8Array {
  const header = new Uint8Array(13)
  const fields = view(header)
  fields.setUint32(0, image.width)
  fields.setUint32(4, image.height)
  header[8] = 8
  header[9] = image.channels === 3 ? 2 : 6
  const data = zlibSync(filterRows(image), { level: 6 })
  return concat(
    PNG_SIGNATURE,
    chunk('IHDR', header),
    ...image.beforeData.map((c) => chunk(c.type, c.data)),
    chunk('IDAT', data),
    ...image.afterData.map((c) => chunk(c.type, c.data)),
    chunk('IEND', new Uint8Array(0)),
  )
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length)
  view(out).setUint32(0, data.length)
  out.set(ascii(type), 4)
  out.set(data, 8)
  view(out).setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)))
  return out
}

/** 行ごとに、差分の絶対値の和が最小のフィルターを選ぶ */
function filterRows({ width, height, channels, pixels }: PngParts): Uint8Array {
  const stride = width * channels
  const out = new Uint8Array((stride + 1) * height)
  const lines = Array.from({ length: 5 }, () => new Uint8Array(stride))
  const [none, sub, upper, average, predicted] = lines
  const sums = new Float64Array(5)
  // 差分は 8 ビットに丸めた後の、0 からの近さで測る
  const size = (v: number) => ((v & 255) < 128 ? v & 255 : 256 - (v & 255))

  for (let y = 0; y < height; y++) {
    const row = y * stride
    sums.fill(0)
    for (let x = 0; x < stride; x++) {
      const value = pixels[row + x]
      const left = x >= channels ? pixels[row + x - channels] : 0
      const up = y > 0 ? pixels[row + x - stride] : 0
      const corner = x >= channels && y > 0 ? pixels[row + x - stride - channels] : 0
      sums[0] += size((none[x] = value))
      sums[1] += size((sub[x] = value - left))
      sums[2] += size((upper[x] = value - up))
      sums[3] += size((average[x] = value - ((left + up) >> 1)))
      sums[4] += size((predicted[x] = value - paeth(left, up, corner)))
    }
    let best = 0
    for (let f = 1; f < 5; f++) if (sums[f] < sums[best]) best = f
    out[y * (stride + 1)] = best
    out.set(lines[best], y * (stride + 1) + 1)
  }
  return out
}
