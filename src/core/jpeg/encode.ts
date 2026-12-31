/** 係数を、最適化したハフマン表のベースライン JPEG として書き出す */
import { ascii, concat, join } from '../bytes.ts'
import { unsupportedJpeg, type JpegComponent, type JpegImage, type JpegSegment } from './codec.ts'

/** 記号ごとの出現数から作った符号。`length[s]` が 0 の記号は使えない */
interface HuffmanCode {
  counts: Uint8Array
  symbols: Uint8Array
  code: Uint16Array
  length: Uint8Array
}

/**
 * 最長 16 ビットの最適な符号を作る(ITU-T T.81 附属書 K.2)。
 * すべて 1 の符号を使わないよう、出現数 1 の仮の記号 256 を混ぜる。
 */
function optimalCode(frequency: Float64Array): HuffmanCode {
  const weight = new Float64Array(257)
  weight.set(frequency)
  weight[256] = 1
  const size = new Int32Array(257)
  const chain = new Int32Array(257).fill(-1)

  for (;;) {
    // 出現数が最小の 2 つ。同じなら番号の大きいほうを先に選び、仮の記号を最長の符号にする
    let a = -1
    let b = -1
    for (let i = 0; i < 257; i++) {
      if (weight[i] === 0) continue
      if (a < 0 || weight[i] <= weight[a]) {
        b = a
        a = i
      } else if (b < 0 || weight[i] <= weight[b]) {
        b = i
      }
    }
    if (b < 0) break
    weight[a] += weight[b]
    weight[b] = 0
    for (size[a]++; chain[a] >= 0; size[a]++) a = chain[a]
    chain[a] = b
    for (size[b]++; chain[b] >= 0; size[b]++) b = chain[b]
  }

  const bits = new Int32Array(258)
  for (let i = 0; i < 257; i++) if (size[i] > 0) bits[size[i]]++
  // 16 ビットを超える符号を、短い符号を 1 つ伸ばして組み替える
  for (let i = 257; i > 16; i--) {
    while (bits[i] > 0) {
      let j = i - 2
      while (bits[j] === 0) j--
      bits[i] -= 2
      bits[i - 1]++
      bits[j + 1] += 2
      bits[j]--
    }
  }
  let longest = 16
  while (bits[longest] === 0) longest--
  bits[longest]-- // 仮の記号の分

  const symbols: number[] = []
  for (let i = 0; i < 256; i++) if (size[i] > 0) symbols.push(i)
  symbols.sort((x, y) => size[x] - size[y] || x - y)

  const result: HuffmanCode = {
    counts: Uint8Array.from({ length: 16 }, (_, i) => bits[i + 1]),
    symbols: Uint8Array.from(symbols),
    code: new Uint16Array(256),
    length: new Uint8Array(256),
  }
  let code = 0
  let k = 0
  for (let length = 1; length <= 16; length++, code <<= 1) {
    for (let i = 0; i < bits[length]; i++, k++, code++) {
      result.code[symbols[k]] = code
      result.length[symbols[k]] = length
    }
  }
  return result
}

/** 0xFF の後に 0x00 を挟みながらビットを書く */
class BitWriter {
  #bytes: Uint8Array
  #size = 0
  #buffer = 0
  #count = 0

  constructor(capacity: number) {
    this.#bytes = new Uint8Array(capacity)
  }

  /** `length` は 16 以下 */
  write(value: number, length: number): void {
    this.#buffer = (this.#buffer << length) | value
    this.#count += length
    while (this.#count >= 8) {
      this.#count -= 8
      this.#push((this.#buffer >>> this.#count) & 255)
    }
    this.#buffer &= (1 << this.#count) - 1
  }

  /** 残りを 1 で埋める */
  finish(): Uint8Array {
    if (this.#count > 0) this.write((1 << (8 - this.#count)) - 1, 8 - this.#count)
    return this.#bytes.subarray(0, this.#size)
  }

  #push(byte: number): void {
    if (this.#size + 2 > this.#bytes.length) {
      const larger = new Uint8Array(this.#bytes.length * 2)
      larger.set(this.#bytes)
      this.#bytes = larger
    }
    this.#bytes[this.#size++] = byte
    if (byte === 0xff) this.#bytes[this.#size++] = 0
  }
}

/** 値を表すのに必要なビット数 */
function magnitude(value: number): number {
  return 32 - Math.clz32(Math.abs(value))
}

type Emit = (part: number, isDc: boolean, symbol: number, value: number, bits: number) => void

/** 1 ブロックを記号の列にする。値は `bits` ビットの表現に直して渡す */
function encodeBlock(coefficients: Int16Array, at: number, predicted: number, part: number, emit: Emit): void {
  const send = (isDc: boolean, run: number, value: number) => {
    const bits = magnitude(value)
    if (bits > (isDc ? 11 : 10)) throw unsupportedJpeg('係数が大きすぎて、ベースラインで書けません')
    emit(part, isDc, (run << 4) | bits, value < 0 ? value + (1 << bits) - 1 : value, bits)
  }
  send(true, 0, coefficients[at] - predicted)
  let run = 0
  for (let k = 1; k < 64; k++) {
    const value = coefficients[at + k]
    if (value === 0) {
      run++
      continue
    }
    for (; run > 15; run -= 16) emit(part, false, 0xf0, 0, 0)
    send(false, run, value)
    run = 0
  }
  if (run > 0) emit(part, false, 0, 0, 0)
}

/** 走査の順に、含まれるブロックをたどる */
function encodeScan(image: JpegImage, components: JpegComponent[], emit: Emit): void {
  const predicted = new Int32Array(components.length)
  const block = (part: number, component: JpegComponent, column: number, row: number) => {
    const at = (row * component.stride + column) * 64
    encodeBlock(component.coefficients, at, predicted[part], part, emit)
    predicted[part] = component.coefficients[at]
  }
  if (components.length === 1) {
    const [component] = components
    for (let y = 0; y < component.rows; y++) for (let x = 0; x < component.columns; x++) block(0, component, x, y)
    return
  }
  const across = components[0].stride / components[0].h
  const down = Math.ceil(image.height / (8 * Math.max(...components.map((c) => c.v))))
  for (let my = 0; my < down; my++) {
    for (let mx = 0; mx < across; mx++) {
      for (const [part, component] of components.entries()) {
        for (let y = 0; y < component.v; y++) {
          for (let x = 0; x < component.h; x++) block(part, component, mx * component.h + x, my * component.v + y)
        }
      }
    }
  }
}

function segment(marker: number, ...parts: Uint8Array[]): Uint8Array {
  const body = concat(...parts)
  if (body.length > 0xffff - 2) throw unsupportedJpeg('セグメントが長すぎます')
  return concat(Uint8Array.of(0xff, marker, (body.length + 2) >> 8, (body.length + 2) & 255), body)
}

function writeScan(image: JpegImage, components: JpegComponent[]): Uint8Array {
  // 輝度に相当する最初の成分と、残りの成分で表を分ける
  const tableOf = components.map((c) => (c === image.components[0] ? 0 : 1))
  const frequency = [0, 1].map(() => [new Float64Array(256), new Float64Array(256)])
  let blocks = 0
  encodeScan(image, components, (part, isDc, symbol) => {
    frequency[tableOf[part]][isDc ? 0 : 1][symbol]++
    if (isDc) blocks++
  })
  const codes = frequency.map((kinds) => kinds.map(optimalCode))

  const writer = new BitWriter(blocks * 16 + 64)
  encodeScan(image, components, (part, isDc, symbol, value, bits) => {
    const { code, length } = codes[tableOf[part]][isDc ? 0 : 1]
    writer.write(code[symbol], length[symbol])
    if (bits > 0) writer.write(value, bits)
  })

  const tables = [...new Set(tableOf)].flatMap((id) =>
    codes[id].map(({ counts, symbols }, kind) => segment(0xc4, Uint8Array.of((kind << 4) | id), counts, symbols)),
  )
  const selectors = components.flatMap((c, i) => [c.id, (tableOf[i] << 4) | tableOf[i]])
  const header = segment(0xda, Uint8Array.of(components.length, ...selectors, 0, 63, 0))
  return concat(...tables, header, writer.finish())
}

/** 1 つの MCU に入れられるのは 10 ブロックまで。超えるなら成分ごとの走査に分ける */
function planScans({ components }: JpegImage): JpegComponent[][] {
  const interleaved = components.reduce((sum, c) => sum + c.h * c.v, 0) <= 10
  return interleaved ? [components] : components.map((c) => [c])
}

/** 係数と量子化表を保ったままベースラインで書けるかを、埋め込みの計算を始める前に調べる */
export function checkEncodable(image: JpegImage): void {
  if (image.components.some(({ quant }) => quant.some((q) => q > 255))) {
    throw unsupportedJpeg('量子化表が 8bit に収まらず、ベースラインで書けません')
  }
  for (const scan of planScans(image)) encodeScan(image, scan, () => {})
}

export function encodeJpeg(image: JpegImage, segments: JpegSegment[]): Uint8Array {
  const { width, height, components } = image
  const quantTables: Uint16Array[] = []
  const quantIds = components.map(({ quant }) => {
    const same = quantTables.findIndex((table) => table.every((q, k) => q === quant[k]))
    return same >= 0 ? same : quantTables.push(quant) - 1
  })
  const frame = segment(
    0xc0,
    Uint8Array.of(8, height >> 8, height & 255, width >> 8, width & 255, components.length),
    Uint8Array.from(components.flatMap((c, i) => [c.id, (c.h << 4) | c.v, quantIds[i]])),
  )
  return join([
    Uint8Array.of(0xff, 0xd8),
    ...segments.map(({ marker, data }) => segment(marker, data)),
    ...quantTables.map((table, id) => segment(0xdb, Uint8Array.of(id), Uint8Array.from(table))),
    frame,
    ...planScans(image).map((scan) => writeScan(image, scan)),
    Uint8Array.of(0xff, 0xd9),
  ])
}

/** APPn の識別子(終端の 0 を含む)で始まるか */
export function hasSignature(segment: JpegSegment, marker: number, signature: string): boolean {
  if (segment.marker !== marker || segment.data.length < signature.length) return false
  return ascii(signature).every((byte, i) => segment.data[i] === byte)
}
