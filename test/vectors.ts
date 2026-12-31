/** 固定テストベクトルの値を、埋め込み済みの画像から計算し直す */
import { concat, fromBits, toBits } from '../src/core/bytes.ts'
import type { Content } from '../src/core/container.ts'
import { associatedData, fileKeys, open, publicKey, type Passphrase } from '../src/core/crypto.ts'
import { extractElements } from '../src/core/file-mode.ts'
import { readJpegElements } from '../src/core/jpeg/cover.ts'
import { HEADER_ELEMENTS, keyedPositions, saltPositions } from '../src/core/layout.ts'
import { isPng } from '../src/core/png/codec.ts'
import { readPngElements } from '../src/core/png/cover.ts'
import { codedLength, convEncode } from '../src/core/sns/conv.ts'
import type { ImageCodec } from '../src/core/sns/image.ts'
import { Projection } from '../src/core/sns/projection.ts'
import { demodulate, openCandidates } from '../src/core/sns/sns-mode.ts'
import { segments, stcExtract } from '../src/core/stc.ts'
import { extract } from '../src/core/stego.ts'

const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')

async function sha256(data: ArrayBufferView): Promise<string> {
  const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(bytes))))
}

/** 文章は、名前のない 1 件の UTF-8 として表す */
export const describeFiles = (content: Content) =>
  Promise.all((typeof content === 'string' ? [{ name: '', data: new TextEncoder().encode(content) }] : content).map(async ({ name, data }) => ({ name, size: data.length, sha256: await sha256(data) })))

export async function describeFile(image: Uint8Array, passphrase: Passphrase) {
  const elements = isPng(image) ? readPngElements(image) : readJpegElements(image)
  const { format, width, height, parity } = elements
  const n = parity.length
  const read = (positions: Uint32Array) => Uint8Array.from(positions, (p) => parity[p])

  const publicPositions = saltPositions(format, width, height, n)
  const salt = fromBits(stcExtract(read(publicPositions), 128))
  const keys = await fileKeys(passphrase, salt)
  const positions = keyedPositions(keys.permutationKey, publicPositions, n)
  const sealedHeader = fromBits(stcExtract(read(positions.subarray(0, HEADER_ELEMENTS)), 256))
  const header = open(keys.headerKey, keys.headerNonce, associatedData(format, n, salt), sealedHeader)!

  const body = positions.subarray(HEADER_ELEMENTS)
  const length = new DataView(header.buffer, header.byteOffset).getUint32(4, true)
  const parts = segments(body.length, length * 8).map((s) =>
    stcExtract(read(body.subarray(s.elementStart, s.elementEnd)), s.bitEnd - s.bitStart),
  )
  return {
    format,
    width,
    height,
    n,
    salt: hex(salt),
    saltPositions: await sha256(publicPositions),
    keys: Object.fromEntries(Object.entries(keys).map(([name, key]) => [name, hex(key)])),
    permutation: await sha256(positions),
    sealedHeader: hex(sealedHeader),
    header: hex(header),
    sealedBody: await sha256(fromBits(concat(...parts))),
    /** セグメントごとのビット列(1 ビット 1 バイト) */
    segments: await Promise.all(parts.map(sha256)),
    files: await describeFiles(await extractElements(elements, passphrase)),
  }
}

export async function describeSns(image: Uint8Array, passphrase: Passphrase, codec: ImageCodec) {
  const [best] = [...demodulate(await codec.decode(image))]
  const { grid, frame } = best
  const { coefficients, dither, order } = new Projection(grid, codedLength(frame.length * 8))
  return {
    columns: grid.columns,
    rows: grid.rows,
    coefficients,
    /** Stream の u32 に戻したディザ */
    dither: await sha256(Uint32Array.from(dither, (d) => d * 4294967296)),
    order: await sha256(order),
    layoutKey: hex(publicKey('sns-layout', Uint8Array.of(grid.columns, 0, grid.rows, 0, coefficients))),
    frame: hex(frame),
    code: await sha256(convEncode(toBits(frame))),
    files: await describeFiles(await openCandidates([best], passphrase)),
  }
}

/** オーバーライドは、取り出した内容だけを比べる */
export async function describeOverride(image: Uint8Array, passphrase: Passphrase, codec: ImageCodec) {
  return { files: await describeFiles(await extract(image, { passphrase, codec })) }
}
