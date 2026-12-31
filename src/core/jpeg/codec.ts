/**
 * JPEG のエントロピー符号と、量子化済み DCT 係数の相互変換。画素には触れない。
 *
 * 警告付きでしか復号できないような破損は、すべて拒否する。
 */
import { StegoError } from '../errors.ts'

/** APPn と COM。順序を保って出力に引き継ぐ */
export interface JpegSegment {
  marker: number
  data: Uint8Array
}

export interface JpegComponent {
  id: number
  h: number
  v: number
  /** 量子化表(ジグザグ順) */
  quant: Uint16Array
  /** 画像の範囲にある実ブロックの数 */
  columns: number
  rows: number
  /** MCU の端数を埋めるダミーブロックを含む、係数配列の横幅(ブロック) */
  stride: number
  /** ジグザグ順の係数。ブロックごとに 64 個、行優先 */
  coefficients: Int16Array
}

/** 係数まで復号した JPEG */
export interface JpegImage {
  width: number
  height: number
  progressive: boolean
  components: JpegComponent[]
  segments: JpegSegment[]
  /** EOI の後に続くデータ */
  trailing: Uint8Array
}

export const MAX_JPEG_SCANS = 200
/** 細切れのセグメントで大量のオブジェクトを作らせないための、APPn と COM の上限 */
export const MAX_JPEG_SEGMENTS = 2000
/** libjpeg 系のデコーダーが受け付ける辺の長さ */
const MAX_EDGE = 65500

export function unsupportedJpeg(reason: string): StegoError {
  return new StegoError('unsupported', `JPEG を処理できません: ${reason}`)
}

const corrupt = () => unsupportedJpeg('データが壊れています')

export function isJpeg(bytes: Uint8Array): boolean {
  return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
}

/** 先読み 9 ビットの表と、それより長い符号のための正準符号の表 */
interface HuffmanTable {
  /** `長さ << 8 | 値`。9 ビットに収まらなければ 0 */
  fast: Uint16Array
  /** 長さ l の符号の最大値(なければ -1)と、値の位置を求めるための差 */
  maxCode: Int32Array
  offset: Int32Array
  values: Uint8Array
}

const FAST_BITS = 9

function buildTable(counts: Uint8Array, values: Uint8Array): HuffmanTable {
  const fast = new Uint16Array(1 << FAST_BITS)
  const maxCode = new Int32Array(18).fill(-1)
  const offset = new Int32Array(18)
  let code = 0
  let k = 0
  for (let length = 1; length <= 16; length++) {
    offset[length] = k - code
    for (let i = 0; i < counts[length - 1]; i++, k++, code++) {
      if (length <= FAST_BITS) {
        const shift = FAST_BITS - length
        fast.fill((length << 8) | values[k], code << shift, (code + 1) << shift)
      }
    }
    // すべて 1 の符号は使えない
    if (counts[length - 1] > 0) {
      if (code > (1 << length) - 1) throw corrupt()
      maxCode[length] = code - 1
    }
    code <<= 1
  }
  return { fast, maxCode, offset, values }
}

/** エントロピー符号のビット列を読む。マーカーの先は読まず、足りなければ破損とする */
class BitReader {
  readonly #data: Uint8Array
  #position: number
  #buffer = 0
  #count = 0
  /** マーカーに達した後に補った、実在しないビットの数 */
  #phantom = 0

  constructor(data: Uint8Array, position: number) {
    this.#data = data
    this.#position = position
  }

  #fill(): void {
    while (this.#count <= 24) {
      let byte = 0
      if (this.#phantom === 0) {
        const data = this.#data
        let at = this.#position
        if (at >= data.length) throw corrupt()
        byte = data[at++]
        if (byte === 0xff) {
          while (data[at] === 0xff) at++
          if (data[at] === 0) {
            this.#position = at + 1
          } else {
            byte = 0
            this.#phantom = 8
          }
        } else {
          this.#position = at
        }
      } else {
        this.#phantom += 8
      }
      this.#buffer = (this.#buffer << 8) | byte
      this.#count += 8
    }
  }

  #consume(bits: number): void {
    this.#count -= bits
    if (this.#count < this.#phantom) throw corrupt()
  }

  /** 1〜16 ビット */
  bits(length: number): number {
    if (this.#count < length) this.#fill()
    const value = (this.#buffer >>> (this.#count - length)) & ((1 << length) - 1)
    this.#consume(length)
    return value
  }

  /** `length` ビットで表された、符号付きの値 */
  signed(length: number): number {
    if (length === 0) return 0
    const value = this.bits(length)
    return value < 1 << (length - 1) ? value - (1 << length) + 1 : value
  }

  symbol(table: HuffmanTable): number {
    if (this.#count < 16) this.#fill()
    const peek = (this.#buffer >>> (this.#count - 16)) & 0xffff
    const entry = table.fast[peek >> (16 - FAST_BITS)]
    if (entry !== 0) {
      this.#consume(entry >> 8)
      return entry & 255
    }
    for (let length = FAST_BITS + 1; length <= 16; length++) {
      const code = peek >> (16 - length)
      if (code <= table.maxCode[length]) {
        this.#consume(length)
        return table.values[code + table.offset[length]]
      }
    }
    throw corrupt()
  }

  /** 端数のビットを捨て、直後にあるはずのマーカーの位置を返す */
  finish(): number {
    if (this.#count - this.#phantom >= 8) throw corrupt()
    const at = this.#position
    if (this.#data[at] !== 0xff || this.#data[at + 1] === 0) throw corrupt()
    return at
  }

  restart(expected: number): void {
    let at = this.finish()
    while (this.#data[at] === 0xff) at++
    if (this.#data[at] !== 0xd0 + expected) throw corrupt()
    this.#position = at + 1
    this.#buffer = 0
    this.#count = 0
    this.#phantom = 0
  }
}

interface ScanComponent {
  component: JpegComponent
  dc: HuffmanTable | undefined
  ac: HuffmanTable | undefined
  predicted: number
}

interface Scan {
  parts: ScanComponent[]
  /** スペクトルの範囲と、逐次近似の上位・下位のビット位置 */
  start: number
  end: number
  high: number
  low: number
}

/** 係数配列の先頭位置 `at` にある 1 ブロックを読む */
type BlockDecoder = (reader: BitReader, part: ScanComponent, at: number) => void

function needTable(table: HuffmanTable | undefined): HuffmanTable {
  if (table === undefined) throw corrupt()
  return table
}

function readDc(reader: BitReader, part: ScanComponent): number {
  const size = reader.symbol(needTable(part.dc))
  if (size > 11) throw corrupt()
  part.predicted += reader.signed(size)
  if (part.predicted < -32768 || part.predicted > 32767) throw corrupt()
  return part.predicted
}

const decodeSequential: BlockDecoder = (reader, part, at) => {
  const { coefficients } = part.component
  coefficients[at] = readDc(reader, part)
  const table = needTable(part.ac)
  for (let k = 1; k < 64; k++) {
    const symbol = reader.symbol(table)
    const size = symbol & 15
    const run = symbol >> 4
    if (size === 0) {
      if (run === 0) return
      if (run !== 15) throw corrupt()
      k += 15
      if (k > 63) throw corrupt()
      continue
    }
    k += run
    if (k > 63 || size > 10) throw corrupt()
    coefficients[at + k] = reader.signed(size)
  }
}

/** Progressive の 4 種類の走査。EOBRUN はブロックをまたいで続く */
function progressiveDecoder(scan: Scan, state: { eobRun: number }): BlockDecoder {
  const { start, end, high, low } = scan
  if (start === 0) {
    if (high === 0) {
      return (reader, part, at) => {
        const value = readDc(reader, part) * (1 << low)
        if (value < -32768 || value > 32767) throw corrupt()
        part.component.coefficients[at] = value
      }
    }
    return (reader, part, at) => {
      if (reader.bits(1) === 1) part.component.coefficients[at] |= 1 << low
    }
  }

  const readEobRun = (reader: BitReader, run: number) => (run === 0 ? 1 : (1 << run) + reader.bits(run))

  if (high === 0) {
    return (reader, part, at) => {
      if (state.eobRun > 0) {
        state.eobRun--
        return
      }
      const { coefficients } = part.component
      const table = needTable(part.ac)
      for (let k = start; k <= end; k++) {
        const symbol = reader.symbol(table)
        const size = symbol & 15
        const run = symbol >> 4
        if (size === 0) {
          if (run < 15) {
            state.eobRun = readEobRun(reader, run) - 1
            return
          }
          k += 15
          if (k > end) throw corrupt()
          continue
        }
        k += run
        if (k > end || size > 10) throw corrupt()
        const value = reader.signed(size) * (1 << low)
        if (value < -32768 || value > 32767) throw corrupt()
        coefficients[at + k] = value
      }
    }
  }

  const step = 1 << low
  /** すでに非ゼロの係数に、1 ビットの補正を加える */
  const refine = (reader: BitReader, coefficients: Int16Array, index: number) => {
    const value = coefficients[index]
    if (reader.bits(1) === 1) coefficients[index] = value + (value > 0 ? step : -step)
  }
  return (reader, part, at) => {
    const { coefficients } = part.component
    const table = needTable(part.ac)
    let k = start
    if (state.eobRun === 0) {
      while (k <= end) {
        const symbol = reader.symbol(table)
        const size = symbol & 15
        let run = symbol >> 4
        let added = 0
        if (size === 0) {
          if (run < 15) {
            state.eobRun = readEobRun(reader, run)
            break
          }
        } else {
          if (size !== 1) throw corrupt()
          added = reader.bits(1) === 1 ? step : -step
        }
        // 履歴がゼロの係数を run 個飛ばす。途中の非ゼロ係数は補正する
        for (; k <= end; k++) {
          if (coefficients[at + k] !== 0) refine(reader, coefficients, at + k)
          else if (run-- === 0) break
        }
        // 指定された数だけゼロの係数が残っていない
        if (k > end) throw corrupt()
        if (added !== 0) coefficients[at + k] = added
        k++
      }
    }
    if (state.eobRun > 0) {
      for (; k <= end; k++) if (coefficients[at + k] !== 0) refine(reader, coefficients, at + k)
      state.eobRun--
    }
  }
}

/** 走査を読み、終わった位置(次のマーカー)を返す */
function decodeScan(
  data: Uint8Array,
  position: number,
  header: { progressive: boolean; mcuColumns: number; mcuRows: number; restartInterval: number },
  scan: Scan,
): number {
  const reader = new BitReader(data, position)
  const state = { eobRun: 0 }
  const decode = header.progressive ? progressiveDecoder(scan, state) : decodeSequential
  const { parts } = scan
  const interleaved = parts.length > 1
  const { columns, rows, stride } = parts[0].component
  const across = interleaved ? header.mcuColumns : columns
  const total = across * (interleaved ? header.mcuRows : rows)

  for (let mcu = 0; mcu < total; mcu++) {
    if (header.restartInterval > 0 && mcu > 0 && mcu % header.restartInterval === 0) {
      if (state.eobRun !== 0) throw corrupt()
      reader.restart((mcu / header.restartInterval - 1) & 7)
      for (const part of parts) part.predicted = 0
    }
    const x = mcu % across
    const y = Math.floor(mcu / across)
    if (!interleaved) {
      decode(reader, parts[0], (y * stride + x) * 64)
      continue
    }
    for (const part of parts) {
      const { h, v, stride: width } = part.component
      for (let by = 0; by < v; by++) {
        for (let bx = 0; bx < h; bx++) decode(reader, part, ((y * v + by) * width + x * h + bx) * 64)
      }
    }
  }
  if (state.eobRun !== 0) throw corrupt()
  return reader.finish()
}

/** マーカーを順に読むための位置と検査 */
class MarkerReader {
  readonly data: Uint8Array
  position = 2

  constructor(data: Uint8Array) {
    this.data = data
  }

  /** 次のマーカーの番号。手前の 0xFF の連続は読み飛ばす */
  marker(): number {
    if (this.data[this.position] !== 0xff) throw corrupt()
    while (this.data[this.position] === 0xff) this.position++
    if (this.position >= this.data.length) throw corrupt()
    const marker = this.data[this.position++]
    if (marker === 0) throw corrupt()
    return marker
  }

  segment(): Uint8Array {
    const { data, position } = this
    if (position + 2 > data.length) throw corrupt()
    const length = (data[position] << 8) | data[position + 1]
    if (length < 2 || position + length > data.length) throw corrupt()
    this.position += length
    return data.subarray(position + 2, position + length)
  }
}

interface Frame {
  width: number
  height: number
  progressive: boolean
  mcuColumns: number
  mcuRows: number
  components: (JpegComponent & { quantId: number; started: boolean; precision: Int8Array })[]
}

function readFrame(marker: number, data: Uint8Array, checkSize: (coefficients: number) => void): Frame {
  if (marker !== 0xc0 && marker !== 0xc1 && marker !== 0xc2) {
    throw unsupportedJpeg(marker >= 0xc9 ? '算術符号には対応していません' : 'ロスレスや階層形式には対応していません')
  }
  if (data.length < 6 || data.length !== 6 + data[5] * 3) throw corrupt()
  if (data[0] !== 8) throw unsupportedJpeg(`${data[0]}bit には対応していません(8bit のみ)`)
  const height = (data[1] << 8) | data[2]
  const width = (data[3] << 8) | data[4]
  const count = data[5]
  if (width === 0 || height === 0) throw unsupportedJpeg('寸法が指定されていません')
  if (width > MAX_EDGE || height > MAX_EDGE) throw unsupportedJpeg(`一辺が ${MAX_EDGE}px を超えています`)
  if (count === 4) throw unsupportedJpeg('CMYK / YCCK には対応していません')
  if (count !== 1 && count !== 3) throw unsupportedJpeg('色成分の数が対象外です')

  const specs = Array.from({ length: count }, (_, i) => {
    const [id, sampling, quantId] = data.subarray(6 + i * 3, 9 + i * 3)
    return { id, h: sampling >> 4, v: sampling & 15, quantId }
  })
  if (new Set(specs.map((s) => s.id)).size !== count) throw corrupt()
  if (specs.some((s) => s.h < 1 || s.h > 4 || s.v < 1 || s.v > 4 || s.quantId > 3)) throw corrupt()
  if (specs.map((s) => s.id).join() === '82,71,66') throw unsupportedJpeg('RGB の JPEG には対応していません')

  const maxH = Math.max(...specs.map((s) => s.h))
  const maxV = Math.max(...specs.map((s) => s.v))
  // 整数倍に拡大できない成分は、標準的なデコーダーが扱えない
  if (specs.some((s) => maxH % s.h !== 0 || maxV % s.v !== 0)) throw unsupportedJpeg('標本化比が対象外です')
  const mcuColumns = Math.ceil(width / (8 * maxH))
  const mcuRows = Math.ceil(height / (8 * maxV))
  checkSize(specs.reduce((sum, s) => sum + mcuColumns * s.h * mcuRows * s.v * 64, 0))

  const components = specs.map((s) => {
    const stride = mcuColumns * s.h
    return {
      ...s,
      quant: new Uint16Array(0),
      columns: Math.ceil(Math.ceil((width * s.h) / maxH) / 8),
      rows: Math.ceil(Math.ceil((height * s.v) / maxV) / 8),
      stride,
      coefficients: new Int16Array(stride * mcuRows * s.v * 64),
      started: false,
      precision: new Int8Array(64).fill(-1),
    }
  })
  return { width, height, progressive: marker === 0xc2, mcuColumns, mcuRows, components }
}

/** 走査の範囲と精度が、これまでの走査と矛盾しないかを調べる */
function checkProgression(frame: Frame, components: Frame['components'], scan: Omit<Scan, 'parts'>): void {
  const { start, end, high, low } = scan
  if (!frame.progressive) {
    if (start !== 0 || end !== 63 || high !== 0 || low !== 0) throw corrupt()
    if (components.some((c) => c.started)) throw corrupt()
    return
  }
  if (start === 0 ? end !== 0 : end < start || end > 63 || components.length !== 1) throw corrupt()
  if (low > 13 || (high !== 0 && low !== high - 1)) throw corrupt()
  for (const { precision } of components) {
    if (start > 0 && precision[0] < 0) throw corrupt()
    for (let k = start; k <= end; k++) {
      if (high !== (precision[k] < 0 ? 0 : precision[k])) throw corrupt()
      if (high === 0 && precision[k] >= 0) throw corrupt()
      precision[k] = low
    }
  }
}

/**
 * JPEG を係数まで復号する。
 * `checkSize` は、係数の配列を確保する前に、その個数を渡して呼ぶ。
 */
export function decodeJpeg(data: Uint8Array, checkSize: (coefficients: number) => void): JpegImage {
  if (!isJpeg(data)) throw unsupportedJpeg('署名がありません')
  const reader = new MarkerReader(data)
  const quantTables: (Uint16Array | undefined)[] = []
  const dcTables: (HuffmanTable | undefined)[] = []
  const acTables: (HuffmanTable | undefined)[] = []
  const segments: JpegSegment[] = []
  let restartInterval = 0
  let frame: Frame | undefined
  let scans = 0

  for (;;) {
    const marker = reader.marker()
    if (marker === 0xd9) break
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) throw corrupt()
    const segment = reader.segment()

    if (marker === 0xdb) {
      readQuantTables(segment, quantTables)
    } else if (marker === 0xc4) {
      readHuffmanTables(segment, dcTables, acTables)
    } else if (marker === 0xdd) {
      if (segment.length !== 2) throw corrupt()
      restartInterval = (segment[0] << 8) | segment[1]
    } else if (marker === 0xda) {
      if (frame === undefined || ++scans > MAX_JPEG_SCANS) throw corrupt()
      const scan = readScanHeader(segment, frame, quantTables, dcTables, acTables)
      reader.position = decodeScan(data, reader.position, { ...frame, restartInterval }, scan)
    } else if ((marker >= 0xe0 && marker <= 0xef) || marker === 0xfe) {
      if (segments.length === MAX_JPEG_SEGMENTS) throw unsupportedJpeg('セグメントが多すぎます')
      segments.push({ marker, data: segment })
    } else if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc8 && marker !== 0xcc) {
      if (frame !== undefined) throw corrupt()
      frame = readFrame(marker, segment, checkSize)
    } else {
      throw unsupportedJpeg(`未知のマーカー 0x${marker.toString(16)} があります`)
    }
  }

  if (frame === undefined || frame.components.some((c) => !c.started)) throw corrupt()
  if (frame.progressive && frame.components.some((c) => c.precision[0] < 0)) throw corrupt()
  checkColorMarkers(segments, frame.components.length)
  return {
    width: frame.width,
    height: frame.height,
    progressive: frame.progressive,
    components: frame.components,
    segments,
    trailing: data.subarray(reader.position),
  }
}

/** 色の解釈に関わる JFIF と Adobe のマーカーを調べる */
function checkColorMarkers(segments: JpegSegment[], components: number): void {
  for (const { marker, data } of segments) {
    const name = String.fromCharCode(...data.subarray(0, 5))
    if (marker === 0xe0 && name === 'JFIF\0' && data.length >= 14 && data[5] !== 1) throw unsupportedJpeg('JFIF の版が未知です')
    if (marker !== 0xee || name !== 'Adobe' || data.length < 12 || components !== 3) continue
    if (data[11] === 0) throw unsupportedJpeg('RGB の JPEG には対応していません')
    if (data[11] !== 1) throw unsupportedJpeg('色変換の指定が不正です')
  }
}

function readQuantTables(segment: Uint8Array, tables: (Uint16Array | undefined)[]): void {
  for (let at = 0; at < segment.length; ) {
    const wide = segment[at] >> 4
    const id = segment[at] & 15
    at++
    if (wide > 1 || id > 3 || at + 64 * (wide + 1) > segment.length) throw corrupt()
    const table = new Uint16Array(64)
    for (let k = 0; k < 64; k++) {
      table[k] = wide === 1 ? (segment[at + k * 2] << 8) | segment[at + k * 2 + 1] : segment[at + k]
    }
    if (table.includes(0)) throw corrupt()
    tables[id] = table
    at += 64 * (wide + 1)
  }
}

function readHuffmanTables(
  segment: Uint8Array,
  dcTables: (HuffmanTable | undefined)[],
  acTables: (HuffmanTable | undefined)[],
): void {
  for (let at = 0; at < segment.length; ) {
    if (at + 17 > segment.length) throw corrupt()
    const kind = segment[at] >> 4
    const id = segment[at] & 15
    const counts = segment.subarray(at + 1, at + 17)
    const total = counts.reduce((sum, c) => sum + c, 0)
    at += 17
    if (kind > 1 || id > 3 || total > 256 || at + total > segment.length) throw corrupt()
    const values = segment.subarray(at, at + total)
    // DC の記号は差分のビット数なので、15 を超えない
    if (kind === 0 && values.some((value) => value > 15)) throw corrupt()
    ;(kind === 0 ? dcTables : acTables)[id] = buildTable(counts, values)
    at += total
  }
}

function readScanHeader(
  segment: Uint8Array,
  frame: Frame,
  quantTables: (Uint16Array | undefined)[],
  dcTables: (HuffmanTable | undefined)[],
  acTables: (HuffmanTable | undefined)[],
): Scan {
  const count = segment[0]
  if (segment.length !== 4 + count * 2 || count < 1 || count > 4) throw corrupt()
  const chosen: Frame['components'] = []
  const parts: ScanComponent[] = []
  for (let i = 0; i < count; i++) {
    const component = frame.components.find((c) => c.id === segment[1 + i * 2])
    const tables = segment[2 + i * 2]
    // 成分は SOF と同じ順に並ぶ
    if (component === undefined || tables >> 4 > 3 || (tables & 15) > 3) throw corrupt()
    if (i > 0 && frame.components.indexOf(component) <= frame.components.indexOf(chosen[i - 1])) throw corrupt()
    chosen.push(component)
    parts.push({ component, dc: dcTables[tables >> 4], ac: acTables[tables & 15], predicted: 0 })
  }
  if (count > 1 && chosen.reduce((sum, c) => sum + c.h * c.v, 0) > 10) throw corrupt()

  const [start, end, approximation] = segment.subarray(1 + count * 2)
  const range = { start, end, high: approximation >> 4, low: approximation & 15 }
  checkProgression(frame, chosen, range)
  for (const component of chosen) {
    if (component.started) continue
    // 量子化表は、その成分の最初の走査の時点のものが有効
    const quant = quantTables[component.quantId]
    if (quant === undefined) throw corrupt()
    component.quant = quant
    component.started = true
  }
  return { parts, ...range }
}
