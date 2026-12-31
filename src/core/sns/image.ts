/** 表示方向を反映し、sRGB に変換した画素。R,G,B,A の順 */
export interface RgbaImage {
  width: number
  height: number
  data: Uint8Array | Uint8ClampedArray
}

/** 投稿先のサイトが行いうる変換 */
export interface Transform {
  /** 長辺の上限。元より大きくはしない */
  maxEdge?: number
  format: 'jpeg' | 'webp'
  quality: number
}

/**
 * SNS モードが使う画像の入出力。Node では sharp、ブラウザでは標準 API で実装する。
 * ビット完全な画素は必要としない。
 */
export interface ImageCodec {
  decode(bytes: Uint8Array): Promise<RgbaImage>
  /** 品質 95 相当の JPEG。メタデータは書かない */
  encodeJpeg(image: RgbaImage): Promise<Uint8Array>
  transform(bytes: Uint8Array, transform: Transform): Promise<Uint8Array>
}
