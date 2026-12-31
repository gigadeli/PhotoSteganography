import { StegoError } from '../core/errors.ts'
import { MAX_PIXELS } from '../core/image-info.ts'
import type { ImageCodec, RgbaImage } from '../core/sns/image.ts'

async function openBitmap(bytes: Uint8Array): Promise<ImageBitmap> {
  let bitmap: ImageBitmap
  try {
    bitmap = await createImageBitmap(new Blob([new Uint8Array(bytes)]), {
      imageOrientation: 'from-image',
      premultiplyAlpha: 'none',
      colorSpaceConversion: 'default',
    })
  } catch {
    throw new StegoError('unsupported', '画像を読み込めません(形式が対象外か、壊れています)')
  }
  if (bitmap.width * bitmap.height > MAX_PIXELS) {
    bitmap.close()
    throw new StegoError('limit', '画像が大きすぎます')
  }
  return bitmap
}

function canvas(width: number, height: number): OffscreenCanvasRenderingContext2D {
  const context = new OffscreenCanvas(width, height).getContext('2d', { colorSpace: 'srgb', willReadFrequently: true })
  if (context === null) throw new StegoError('limit', '画像の処理に必要なメモリを確保できません')
  return context
}

/** 大きすぎる Canvas は、エラーにならずに中身が空になることがある */
function checkAlive(context: OffscreenCanvasRenderingContext2D): void {
  if (context.isContextLost?.()) throw new StegoError('limit', 'この画像は、このブラウザで扱える大きさを超えています')
}

async function encode(context: OffscreenCanvasRenderingContext2D, type: string, quality: number): Promise<Uint8Array> {
  checkAlive(context)
  const blob = await context.canvas.convertToBlob({ type, quality })
  // 対応していない形式を頼むと、黙って PNG になる
  if (blob.type !== type) throw new StegoError('unsupported', `このブラウザは ${type} を書き出せません`)
  return new Uint8Array(await blob.arrayBuffer())
}

/** ブラウザ標準の画像 API による入出力。Worker の中で動く */
export const browserCodec: ImageCodec = {
  async decode(bytes): Promise<RgbaImage> {
    const bitmap = await openBitmap(bytes)
    try {
      const { width, height } = bitmap
      const context = canvas(width, height)
      context.drawImage(bitmap, 0, 0)
      const { data } = context.getImageData(0, 0, width, height)
      checkAlive(context)
      return { width, height, data }
    } finally {
      bitmap.close()
    }
  },

  async encodeJpeg({ width, height, data }) {
    const context = canvas(width, height)
    context.putImageData(new ImageData(new Uint8ClampedArray(data), width, height), 0, 0)
    return encode(context, 'image/jpeg', 0.95)
  },

  async transform(bytes, { maxEdge = Infinity, format, quality }) {
    const bitmap = await openBitmap(bytes)
    try {
      const scale = Math.min(1, maxEdge / Math.max(bitmap.width, bitmap.height))
      const width = Math.max(1, Math.round(bitmap.width * scale))
      const height = Math.max(1, Math.round(bitmap.height * scale))
      const context = canvas(width, height)
      context.imageSmoothingQuality = 'high'
      context.drawImage(bitmap, 0, 0, width, height)
      return await encode(context, `image/${format}`, quality / 100)
    } finally {
      bitmap.close()
    }
  },
}
