/** 画面と Worker の間でやり取りする内容 */
import type { Content, FileOptions, ImageKind, StegoErrorCode } from '../core/stego.ts'

export type Mode = 'file' | 'sns'

export interface ImageSettings extends FileOptions {
  robust?: boolean
  maxEdge?: number
  background?: [number, number, number]
  /** ファイルモードだけ。省略すると見分ける */
  kind?: ImageKind
}

export interface CapacityReport {
  capacity: number
  recommended: number
  /** オーバーライドを使った場合の上限 */
  overrideCapacity: number
  /** 選んだファイルの圧縮後のサイズ。ファイルがなければ null */
  stored: number | null
  /** SNS モードと、見分けられない場合は null */
  kind: ImageKind | null
}

export interface EmbedReport {
  image: Uint8Array
  notices: string[]
  stored: number
  capacity: number
  recommended: number
  /** SNS モードだけ。変換の名前と、復元できたか(試験できなければ null) */
  simulation: { name: string; recovered: boolean | null }[]
  /** SNS モードと、見分けられない場合は null */
  kind: ImageKind | null
}

export interface Requests {
  /** 文章を圧縮した後のサイズ */
  measure: { text: string }
  capacity: { image: File; files: File[]; mode: Mode; settings: ImageSettings }
  embed: { image: File; content: string | File[]; mode: Mode; settings: ImageSettings; passphrase: string | null }
  extract: { image: File; passphrase: string | null }
}

export interface Responses {
  measure: number
  capacity: CapacityReport
  embed: EmbedReport
  extract: Content
}

export type Method = keyof Requests

export type Reply = { ok: true; value: Responses[Method] } | { ok: false; code: StegoErrorCode | 'unknown'; message: string }
