/** 画面と Worker の間でやり取りする内容 */
import type { CoverOptions, ImageKind, SnsProfile, StegoErrorCode, StegoFile } from '../core/stego.ts'

export type Mode = 'file' | 'sns'

export interface ImageSettings extends CoverOptions {
  profile?: SnsProfile
  maxEdge?: number
  background?: [number, number, number]
  /** 省略すると、画像の種類に応じて決める */
  headroom?: boolean
  /** 省略すると見分ける */
  kind?: ImageKind
}

export interface CapacityReport {
  capacity: number
  /** SNS モードでは目安がないので、最大と同じ */
  recommended: number
  /** 選んだファイルの圧縮後のサイズ。ファイルがなければ null */
  stored: number | null
  /** 見分けられなければ null */
  kind: ImageKind | null
}

export interface EmbedReport {
  image: Uint8Array
  notices: string[]
  stored: number
  capacity: number
  /** SNS モードだけ。変換の名前と、復元できたか(試験できなければ null) */
  simulation: { name: string; recovered: boolean | null }[]
  profile: SnsProfile | null
  /** 見分けられなければ null */
  kind: ImageKind | null
}

export interface Requests {
  capacity: { image: File; files: File[]; mode: Mode; settings: ImageSettings }
  embed: { image: File; files: File[]; mode: Mode; settings: ImageSettings; passphrase: string | null }
  extract: { image: File; passphrase: string | null }
}

export interface Responses {
  capacity: CapacityReport
  embed: EmbedReport
  extract: StegoFile[]
}

export type Method = keyof Requests

export type Reply = { ok: true; value: Responses[Method] } | { ok: false; code: StegoErrorCode | 'unknown'; message: string }
