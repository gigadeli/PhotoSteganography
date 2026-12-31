/**
 * エラーの種類。
 *
 * - `no-data`     : 取り出せない。データなし、パスフレーズ違い、破損を区別しない(設計書 G3b)
 * - `unsupported` : 画像形式が対象外、または壊れている
 * - `limit`       : 資源の上限を超えた
 * - `capacity`    : 画像に入りきらない
 * - `input`       : 引数や入力ファイルの誤り
 * - `internal`    : 自己検証の失敗など、起きてはならない状態
 */
export type StegoErrorCode = 'no-data' | 'unsupported' | 'limit' | 'capacity' | 'input' | 'internal'

export class StegoError extends Error {
  readonly code: StegoErrorCode

  constructor(code: StegoErrorCode, message: string) {
    super(message)
    this.name = 'StegoError'
    this.code = code
  }
}

/** 抽出の失敗は、原因によらず必ずこの 1 種類にする */
export function noData(): StegoError {
  return new StegoError('no-data', '取り出せませんでした。パスフレーズが違うか、データが入っていないか、壊れています')
}
