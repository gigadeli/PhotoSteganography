/**
 * 厳密な DEFLATE の展開(RFC 1951)。
 *
 * fflate は、入力の末尾に残った余分なバイトを知らせない。ここでは、出力の長さがちょうど一致し、
 * 入力を最後のバイトまで使い切ったものだけを受理する。出力は指定の長さより多く確保しない。
 */

/** 展開できない入力。呼び出し側が、状況に応じたエラーに直す */
export class InflateError extends Error {}

const FAST_BITS = 10

/** 正準ハフマン符号。`fast` は `値 << 4 | 長さ`、長い符号は `first` / `offset` で引く */
interface Code {
  fast: Uint16Array
  counts: Uint16Array
  symbols: Uint16Array
}

function buildCode(lengths: Uint8Array, allowIncomplete: boolean): Code {
  const counts = new Uint16Array(16)
  for (const length of lengths) counts[length]++
  counts[0] = 0
  let left = 1
  for (let length = 1; length <= 15; length++) {
    left = left * 2 - counts[length]
    if (left < 0) throw new InflateError('符号が多すぎる')
  }
  // 使われない符号が残るのは、1 ビットの符号が 1 つだけの場合に限る(zlib と同じ)
  const used = lengths.reduce((sum, length) => sum + (length > 0 ? 1 : 0), 0)
  if (left > 0 && !(allowIncomplete && (used === 0 || (used === 1 && counts[1] === 1)))) {
    throw new InflateError('符号が足りない')
  }

  const offsets = new Uint16Array(16)
  for (let length = 1; length < 15; length++) offsets[length + 1] = offsets[length] + counts[length]
  const symbols = new Uint16Array(used)
  for (let symbol = 0; symbol < lengths.length; symbol++) {
    if (lengths[symbol] > 0) symbols[offsets[lengths[symbol]]++] = symbol
  }

  const fast = new Uint16Array(1 << FAST_BITS)
  let code = 0
  let index = 0
  for (let length = 1; length <= FAST_BITS; length++, code <<= 1) {
    for (let i = 0; i < counts[length]; i++, code++, index++) {
      // 符号は上位ビットから送られ、ビット列は下位から読むので、逆順にして引く
      let reversed = 0
      for (let b = 0; b < length; b++) reversed |= ((code >> b) & 1) << (length - 1 - b)
      for (let k = reversed; k < fast.length; k += 1 << length) fast[k] = (symbols[index] << 4) | length
    }
  }
  return { fast, counts, symbols }
}

const LENGTH_BASE = Uint16Array.of(3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258)
const LENGTH_EXTRA = Uint8Array.of(0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0)
const DISTANCE_BASE = Uint16Array.of(1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577)
const DISTANCE_EXTRA = Uint8Array.of(0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13)
const CODE_LENGTH_ORDER = Uint8Array.of(16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15)

let fixedCodes: [Code, Code] | undefined

function fixed(): [Code, Code] {
  return (fixedCodes ??= [
    buildCode(Uint8Array.from({ length: 288 }, (_, i) => (i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8)), false),
    buildCode(new Uint8Array(32).fill(5), false),
  ])
}

class Inflater {
  readonly #data: Uint8Array
  readonly #out: Uint8Array
  #position = 0
  #buffer = 0
  #count = 0
  #written = 0

  constructor(data: Uint8Array, length: number) {
    this.#data = data
    this.#out = new Uint8Array(length)
  }

  /** `exact` なら、出力が用意した長さとちょうど一致することを求める */
  run(exact: boolean): Uint8Array {
    let last = false
    while (!last) {
      last = this.#bits(1) === 1
      const type = this.#bits(2)
      if (type === 0) this.#stored()
      else if (type === 1) this.#block(...fixed())
      else if (type === 2) this.#block(...this.#dynamicCodes())
      else throw new InflateError('ブロックの種類が不正')
    }
    if (exact && this.#written !== this.#out.length) throw new InflateError('出力が短い')
    // 先読みしたのに使わなかったバイトも、余分なデータとして数える
    if (this.#position - (this.#count >> 3) !== this.#data.length) throw new InflateError('末尾に余分なデータがある')
    return this.#out.subarray(0, this.#written)
  }

  /** 入力が尽きるまで、25 ビット以上を用意する */
  #fill(): void {
    while (this.#count <= 24 && this.#position < this.#data.length) {
      this.#buffer |= this.#data[this.#position++] << this.#count
      this.#count += 8
    }
  }

  #consume(length: number): void {
    if (length > this.#count) throw new InflateError('入力が途中で切れている')
    this.#buffer >>>= length
    this.#count -= length
  }

  #bits(length: number): number {
    if (length === 0) return 0
    if (this.#count < length) this.#fill()
    const value = this.#buffer & ((1 << length) - 1)
    this.#consume(length)
    return value
  }

  #symbol({ fast, counts, symbols }: Code): number {
    if (this.#count < 15) this.#fill()
    const entry = fast[this.#buffer & ((1 << FAST_BITS) - 1)]
    if (entry !== 0) {
      this.#consume(entry & 15)
      return entry >> 4
    }
    let code = 0
    let first = 0
    let index = 0
    for (let length = 1; length <= 15; length++) {
      code |= (this.#buffer >>> (length - 1)) & 1
      if (code - counts[length] < first) {
        this.#consume(length)
        return symbols[index + code - first]
      }
      index += counts[length]
      first = (first + counts[length]) << 1
      code <<= 1
    }
    throw new InflateError('未定義の符号')
  }

  #stored(): void {
    this.#consume(this.#count & 7)
    const length = this.#bits(16)
    if (this.#bits(16) !== (length ^ 0xffff)) throw new InflateError('無圧縮ブロックの長さが不正')
    // 先読みした分を入力に戻す
    this.#position -= this.#count >> 3
    this.#buffer = 0
    this.#count = 0
    if (this.#position + length > this.#data.length) throw new InflateError('入力が途中で切れている')
    if (this.#written + length > this.#out.length) throw new InflateError('出力が長い')
    this.#out.set(this.#data.subarray(this.#position, this.#position + length), this.#written)
    this.#position += length
    this.#written += length
  }

  #dynamicCodes(): [Code, Code] {
    const literals = this.#bits(5) + 257
    const distances = this.#bits(5) + 1
    const count = this.#bits(4) + 4
    if (literals > 286 || distances > 30) throw new InflateError('符号の数が不正')
    const order = new Uint8Array(19)
    for (let i = 0; i < count; i++) order[CODE_LENGTH_ORDER[i]] = this.#bits(3)
    const code = buildCode(order, false)

    const lengths = new Uint8Array(literals + distances)
    for (let i = 0; i < lengths.length; ) {
      const symbol = this.#symbol(code)
      if (symbol < 16) {
        lengths[i++] = symbol
        continue
      }
      if (symbol === 16 && i === 0) throw new InflateError('繰り返す長さがない')
      const value = symbol === 16 ? lengths[i - 1] : 0
      const repeat = symbol === 16 ? 3 + this.#bits(2) : symbol === 17 ? 3 + this.#bits(3) : 11 + this.#bits(7)
      if (i + repeat > lengths.length) throw new InflateError('符号の長さが多すぎる')
      lengths.fill(value, i, i + repeat)
      i += repeat
    }
    if (lengths[256] === 0) throw new InflateError('終端の符号がない')
    return [buildCode(lengths.subarray(0, literals), true), buildCode(lengths.subarray(literals), true)]
  }

  #block(literals: Code, distances: Code): void {
    const out = this.#out
    for (;;) {
      const symbol = this.#symbol(literals)
      if (symbol < 256) {
        if (this.#written === out.length) throw new InflateError('出力が長い')
        out[this.#written++] = symbol
        continue
      }
      if (symbol === 256) return
      if (symbol > 285) throw new InflateError('長さの符号が不正')
      const length = LENGTH_BASE[symbol - 257] + this.#bits(LENGTH_EXTRA[symbol - 257])
      const code = this.#symbol(distances)
      if (code > 29) throw new InflateError('距離の符号が不正')
      const distance = DISTANCE_BASE[code] + this.#bits(DISTANCE_EXTRA[code])
      if (distance > this.#written) throw new InflateError('距離が出力の先頭を越えている')
      if (this.#written + length > out.length) throw new InflateError('出力が長い')
      for (let end = this.#written + length; this.#written < end; this.#written++) {
        out[this.#written] = out[this.#written - distance]
      }
    }
  }
}

/** raw deflate を、ちょうど `length` バイトに展開する */
export function inflateRaw(data: Uint8Array, length: number): Uint8Array {
  return new Inflater(data, length).run(true)
}

function adler32(bytes: Uint8Array): number {
  let a = 1
  let b = 0
  for (let i = 0; i < bytes.length; ) {
    // 32 ビットの範囲を越えない長さごとに剰余を取る
    for (const end = Math.min(i + 3800, bytes.length); i < end; i++) {
      a += bytes[i]
      b += a
    }
    a %= 65521
    b %= 65521
  }
  return ((b << 16) | a) >>> 0
}

/**
 * zlib 形式(見出しと Adler-32 付き)を、ちょうど `length` バイトに展開する。
 * `exact` を false にすると、`length` は上限になる。
 */
export function inflateZlib(data: Uint8Array, length: number, exact = true): Uint8Array {
  if (data.length < 6) throw new InflateError('入力が途中で切れている')
  const header = (data[0] << 8) | data[1]
  if ((data[0] & 15) !== 8 || data[0] >> 4 > 7 || header % 31 !== 0 || (data[1] & 32) !== 0) {
    throw new InflateError('zlib の見出しが不正')
  }
  const out = new Inflater(data.subarray(2, -4), length).run(exact)
  const end = data.length
  const check = ((data[end - 4] << 24) | (data[end - 3] << 16) | (data[end - 2] << 8) | data[end - 1]) >>> 0
  if (adler32(out) !== check) throw new InflateError('検査値が合わない')
  return out
}
