import { StegoError } from './errors.ts'
import type { Stream } from './crypto.ts'

/** §7 の format。暗号の関連データと公開配置に入る */
export const FORMAT_PNG = 1
export const FORMAT_JPEG = 2

/** 埋め込み後の画像だけから再現できる情報。抽出側が使うのはこれだけ */
export interface Elements {
  format: number
  /** Orientation を適用する前の、画像ヘッダの値 */
  width: number
  height: number
  /** 要素の偶奇(0/1)。長さが要素数 n */
  parity: Uint8Array
}

export interface Cover extends Elements {
  /** 384 + M の上限(§10) */
  bitLimit: number
  /** これを超えたら注意を表示するビット数(§10) */
  bitNotice: number
  notices: string[]
  costs(): Float32Array
  /** 偶奇を反転する要素を 1 とした列に従って画像を変更し、符号化して返す */
  write(change: Uint8Array, directions: Stream): Uint8Array
}

export interface CoverOptions {
  /** 副画像や動画など、主画像以外を捨てて処理する */
  stripExtras?: boolean
  /** 表示に必要なもの以外のメタデータを除く */
  stripMetadata?: boolean
  /** C2PA の来歴情報を捨てて処理する */
  discardProvenance?: boolean
  /** 処理に使うメモリの上限(推定値と比べる) */
  maxMemory?: number
}

const DEFAULT_MAX_MEMORY = 4 * 1024 ** 3
export const MAX_INPUT_BYTES = 512 * 1024 ** 2

export function checkMemory(estimate: number, limit = DEFAULT_MAX_MEMORY): void {
  if (estimate > limit) {
    const mib = (bytes: number) => Math.ceil(bytes / 1024 ** 2).toLocaleString('en-US')
    throw new StegoError('limit', `画像が大きすぎます(必要なメモリの推定 ${mib(estimate)} MiB、上限 ${mib(limit)} MiB)`)
  }
}

export const PROVENANCE_REJECTED =
  'C2PA の来歴情報が付いています。変更すると検証が成立しなくなるため処理しません。来歴を捨ててよければ --discard-provenance を指定してください'
