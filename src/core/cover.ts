import { StegoError } from './errors.ts'
import type { Stream } from './crypto.ts'
import type { RawElements, RawValues } from './override.ts'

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

/** 読み取った画像。通常の埋め込みとオーバーライドの、どちらとしても調べられる */
export interface Readable extends Elements {
  /** オーバーライドで使う、値の直接の読み取り。対象の要素は `parity` と同じとは限らない */
  raw: RawValues
}

export interface Cover extends Readable {
  /** 384 + M の上限(§10) */
  bitLimit: number
  /** これを超えたら注意を表示するビット数(§10) */
  bitNotice: number
  notices: string[]
  costs(): Float32Array
  /** 偶奇を反転する要素を 1 とした列に従って画像を変更し、符号化して返す */
  write(change: Uint8Array, directions: Stream): Uint8Array
  /** オーバーライドで使う。画像の写しに `fill` で直接書き込み、符号化して返す */
  writeRaw(fill: (raw: RawElements) => Promise<void>): Promise<Uint8Array>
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

/** 写真によらず決まって起きることの説明。画面では、写真に固有の注意と分けて扱う */
export const ROUTINE_NOTICES = {
  progressive: 'プログレッシブ形式の JPEG は、ベースライン形式で書き出します',
  expanded: 'グレースケールやパレットの PNG は、RGB に展開して書き出します。ファイルは大きくなります',
  reencoded: '撮影情報、色の設定、来歴情報、HDR 情報は消えます',
}

export const PROVENANCE_REJECTED =
  '来歴情報(C2PA)付きの写真です。埋め込むと来歴を証明できなくなります。捨ててよければ --discard-provenance を使ってください'
