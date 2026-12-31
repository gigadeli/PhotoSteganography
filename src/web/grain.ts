/** マス目の一辺(CSS ピクセル) */
const CELL = 8

const shares = new WeakMap<HTMLCanvasElement, number>()

/**
 * 容量のうち使う割合だけ、写真の上のマス目を灯す。
 * 実際に変更する場所ではなく、量の目安を表す。割合を省くと、前と同じ割合で描き直す。
 */
export function drawGrain(canvas: HTMLCanvasElement, image: HTMLImageElement, share = shares.get(canvas) ?? 0): void {
  shares.set(canvas, share)
  const { clientWidth: width, clientHeight: height } = image
  canvas.hidden = share === 0 || width === 0 || height === 0
  if (canvas.hidden) return

  const scale = window.devicePixelRatio || 1
  canvas.width = Math.round(width * scale)
  canvas.height = Math.round(height * scale)
  canvas.style.width = `${width}px`
  canvas.style.height = `${height}px`
  const context = canvas.getContext('2d')!
  context.scale(scale, scale)
  const over = share > 1
  context.fillStyle = over ? 'rgb(168 36 44 / 0.55)' : 'rgb(255 255 255 / 0.62)'

  const columns = Math.ceil(width / CELL)
  const rows = Math.ceil(height / CELL)
  // 割合が増えたとき、灯っているマスはそのままで新しいマスが加わるよう、固定の順序で選ぶ
  let state = 0x2545f491
  for (let i = 0; i < columns * rows; i++) {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    if ((state >>> 0) / 4294967296 >= share) continue
    context.fillRect((i % columns) * CELL + 1, Math.floor(i / columns) * CELL + 1, CELL - 2, CELL - 2)
  }
}
