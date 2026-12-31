import sharp from 'sharp'
import { StegoError } from '../core/errors.ts'
import { MAX_PIXELS } from '../core/image-info.ts'
import type { ImageCodec } from '../core/sns/image.ts'

function decodeFailed(): StegoError {
  return new StegoError('unsupported', '画像を読み込めません(形式が対象外か、壊れているか、大きすぎます)')
}

/** Node 用の画像の入出力。表示方向を反映し、埋め込まれた ICC プロファイルから sRGB へ変換する */
export const sharpCodec: ImageCodec = {
  async decode(bytes) {
    try {
      const { data, info } = await sharp(bytes, { limitInputPixels: MAX_PIXELS })
        .autoOrient()
        .toColourspace('srgb')
        .ensureAlpha()
        .raw({ depth: 'uchar' })
        .toBuffer({ resolveWithObject: true })
      return { width: info.width, height: info.height, data }
    } catch {
      throw decodeFailed()
    }
  },

  async encodeJpeg({ width, height, data }) {
    return new Uint8Array(
      await sharp(data, { raw: { width, height, channels: 4 } })
        .removeAlpha()
        .jpeg({ quality: 95, chromaSubsampling: '4:4:4' })
        .toBuffer(),
    )
  },

  async transform(bytes, { maxEdge, format, quality }) {
    let image = sharp(bytes).autoOrient()
    if (maxEdge !== undefined) image = image.resize(maxEdge, maxEdge, { fit: 'inside', withoutEnlargement: true })
    return new Uint8Array(await (format === 'webp' ? image.webp({ quality }) : image.jpeg({ quality })).toBuffer())
  },
}
