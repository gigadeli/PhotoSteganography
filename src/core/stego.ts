import { equal } from './bytes.ts'
import { packContainer, type Content } from './container.ts'
import { MAX_INPUT_BYTES, ROUTINE_NOTICES, type Cover, type CoverOptions, type Readable } from './cover.ts'
import { randomBytes, SALT_BYTES, secretStream, type Passphrase } from './crypto.ts'
import { StegoError } from './errors.ts'
import { embedElements, extractElements, maxStored, usedBits } from './file-mode.ts'
import { checkBeforeDecoding, detectFormat, type ImageFormat } from './image-info.ts'
import { classify, measureTraits, type ImageKind } from './image-kind.ts'
import { isJpeg } from './jpeg/codec.ts'
import { openJpegCover, readJpegElements } from './jpeg/cover.ts'
import { embedOverride, extractOverride, overrideCapacity } from './override.ts'
import { isPng } from './png/codec.ts'
import { openPngCover, readPngElements } from './png/cover.ts'
import { buildFrame, FRAME_OVERHEAD, frameSizes } from './sns/frame.ts'
import type { Grid } from './sns/grid.ts'
import type { ImageCodec, RgbaImage, Transform } from './sns/image.ts'
import {
  addHeadroom,
  COARSE,
  demodulateOverride,
  embedOverrideFrame,
  expectedChange,
  FINE,
  measureOverride,
  OVERRIDE_STEPS,
  overrideGrid,
  overrideSizes,
  worthwhileSteps,
  type Density,
} from './sns/override.ts'
import { measure, probeFrame, readProbe, simulate, TRANSFORMS, type Measurement, type SimulationRow } from './sns/simulate.ts'
import {
  demodulate,
  embedFrame,
  flatten,
  limitEdge,
  MIN_EDGE,
  openCandidates,
  snsGrid,
  STEPS,
} from './sns/sns-mode.ts'
import type { StcRunner } from './stc.ts'

export type { Content, StegoFile } from './container.ts'
export type { CoverOptions } from './cover.ts'
export type { Passphrase } from './crypto.ts'
export { StegoError, type StegoErrorCode } from './errors.ts'
export type { ImageKind } from './image-kind.ts'
export type { ImageCodec, RgbaImage } from './sns/image.ts'
export type { StcRunner } from './stc.ts'
export type { SimulationRow } from './sns/simulate.ts'

/** 最も短いコンテナ。文章であることを示す 2 B と、本文 1 B */
const MIN_CONTAINER = 3

/** これを超えると、投稿時の制限に触れうる(§9.1) */
const POST_SIZE_NOTICE = 2_000_000

/** Node の Buffer は slice の意味が違うので、素の Uint8Array として扱う */
function checkInput(image: Uint8Array): Uint8Array {
  if (image.length > MAX_INPUT_BYTES) throw new StegoError('limit', '画像ファイルが大きすぎます')
  return new Uint8Array(image.buffer, image.byteOffset, image.length)
}

/** コンテナ化と圧縮の後のバイト数 */
export function storedSize(content: Content, maxUnpacked?: number): number {
  return packContainer(content, maxUnpacked).stored.length
}

function doesNotFit(stored: number, limit: number): StegoError {
  const bytes = (value: number) => `${value.toLocaleString('en-US')} バイト`
  return new StegoError('capacity', `画像に入りきりません(圧縮後 ${bytes(stored)}、上限 ${bytes(limit)})`)
}

// ---- ファイルモード ----

export interface FileOptions extends CoverOptions {
  /** 画質と引き換えに、入る量を増やす */
  override?: boolean
}

export interface EmbedOptions extends FileOptions {
  passphrase: Passphrase
  maxUnpacked?: number
  /** STC の計算を並列に行う場合に渡す */
  stc?: StcRunner
  /** 画像の種類(`identify` の結果か、利用者の指定)。種類に応じた注意を加える */
  kind?: ImageKind | null
}

export interface EmbedResult {
  image: Uint8Array
  /** 利用者に伝えるべきこと(失われた情報、残るメタデータ、埋め込み量の注意など) */
  notices: string[]
  /** 圧縮後のコンテナのバイト数と、その上限 */
  stored: number
  capacity: number
  /** 変更が目立ちにくい目安 */
  recommended: number
}

export interface CapacityResult {
  /** 格納できるコンテナ(圧縮後)の最大バイト数 */
  capacity: number
  /** これを超えると、変更が目立ちやすくなる注意を表示するバイト数 */
  recommended: number
  /** オーバーライドを使った場合の上限。通常より少なければ、通常と同じ */
  overrideCapacity: number
  notices: string[]
}

const OVERRIDE_NOTICE = 'オーバーライドで埋め込んだので、画質が下がっています'

function unknownFormat(): StegoError {
  return new StegoError('unsupported', '対応していない画像形式です(ファイルモードは PNG と JPEG のみ)')
}

function openCover(input: Uint8Array, options: CoverOptions): Cover {
  const image = checkInput(input)
  if (isPng(image)) return openPngCover(image, options)
  if (isJpeg(image)) return openJpegCover(image, options)
  throw unknownFormat()
}

function readElements(input: Uint8Array): Readable {
  const image = checkInput(input)
  if (isPng(image)) return readPngElements(image)
  if (isJpeg(image)) return readJpegElements(image)
  throw unknownFormat()
}

/** 画像に入る量を調べる。実際に入るかは `storedSize(content) <= capacity` で判断できる */
export function capacity(image: Uint8Array, options: FileOptions = {}): CapacityResult {
  const cover = openCover(image, options)
  const { normal, extended } = fileLimits(cover)
  const usable = (limit: number) => (limit < MIN_CONTAINER ? 0 : limit)
  const limit = usable(options.override ? extended : normal)
  return {
    capacity: limit,
    // オーバーライドは画質を諦めて使うものなので、目立ちにくい目安はない
    recommended: options.override ? limit : recommendedFor(cover, limit),
    overrideCapacity: usable(extended),
    notices: cover.notices,
  }
}

/** 通常の上限と、オーバーライドを使った場合の上限。低画質の JPEG では、通常の方法のほうが多く入ることがある */
function fileLimits(cover: Cover): { normal: number; extended: number } {
  const normal = maxStored(cover)
  return { normal, extended: Math.max(normal, overrideCapacity(cover.raw)) }
}

function recommendedFor(cover: Cover, limit: number): number {
  return Math.min(limit, Math.max(0, Math.floor((cover.bitNotice - usedBits(0)) / 8)))
}

export async function embed(image: Uint8Array, content: Content, options: EmbedOptions): Promise<EmbedResult> {
  const packed = packContainer(content, options.maxUnpacked)
  const stored = packed.stored.length
  const cover = openCover(image, options)
  const { normal, extended } = fileLimits(cover)
  const limit = options.override ? extended : normal
  if (limit < MIN_CONTAINER) throw new StegoError('capacity', '画像が小さすぎるか平坦すぎて、データを入れられません')
  if (stored > limit) throw doesNotFit(stored, limit)

  const salt = randomBytes(SALT_BYTES)
  // オーバーライドの方法では入りきらず、通常の方法なら入ることもある
  if (options.override && stored <= overrideCapacity(cover.raw)) {
    const output = await cover.writeRaw(async (raw) => void (await embedOverride(raw, packed, options.passphrase, salt)))
    await verify(output, content, { passphrase: options.passphrase, maxUnpacked: options.maxUnpacked })
    return { image: output, notices: [...cover.notices, OVERRIDE_NOTICE], stored, capacity: limit, recommended: limit }
  }
  const change = await embedElements(cover, cover.costs(), packed, options.passphrase, salt, options.stc)
  const output = cover.write(change, secretStream())
  await verify(output, content, { passphrase: options.passphrase, maxUnpacked: options.maxUnpacked })

  const notices = [...cover.notices]
  if (options.kind === 'line-art') {
    notices.push('線画はわずかな変化も目立ちます。ファイルモードには写真のほうが向いています')
  }
  if (usedBits(stored) > cover.bitNotice) {
    notices.push('埋め込む量が多いので、画質が少し変わり、ファイルも大きくなります')
  }
  return { image: output, notices, stored, capacity: limit, recommended: recommendedFor(cover, limit) }
}

/** 書き出す内容から実際に取り出し、入力と一致することを確かめる */
async function verify(output: Uint8Array, content: Content, options: ExtractOptions): Promise<void> {
  let restored: Content = []
  try {
    restored = await extract(output, options)
  } catch {
    // 下の比較で失敗として扱う
  }
  if (!sameContent(content, restored)) throw new StegoError('internal', '自己検証に失敗しました。出力は作成していません')
}

function sameContent(a: Content, b: Content): boolean {
  if (typeof a === 'string' || typeof b === 'string') return a === b
  return a.length === b.length && a.every((file, i) => file.name === b[i].name && equal(file.data, b[i].data))
}

// ---- 抽出(両モード共通) ----

export interface ExtractOptions {
  passphrase: Passphrase
  maxUnpacked?: number
  /** 渡すと、ファイルモードで取り出せなかったときに SNS モードも試す */
  codec?: ImageCodec
}

export async function extract(image: Uint8Array, options: ExtractOptions): Promise<Content> {
  const { passphrase, maxUnpacked, codec } = options
  let failure: StegoError
  try {
    const elements = readElements(image)
    try {
      return await extractElements(elements, passphrase, maxUnpacked)
    } catch (error) {
      if (!(error instanceof StegoError) || error.code !== 'no-data') throw error
    }
    return await extractOverride(elements.raw, passphrase, maxUnpacked)
  } catch (error) {
    if (!(error instanceof StegoError) || codec === undefined) throw error
    failure = error
  }
  try {
    const pixels = await decodeForReading(image, codec)
    // オーバーライドは同期列の有無ですぐに見分けられるので、先に調べる
    const candidates = function* () {
      yield* demodulateOverride(pixels)
      yield* demodulate(pixels)
    }
    return await openCandidates(candidates(), passphrase, maxUnpacked)
  } catch (error) {
    // 上限エラーは「データなし」で隠さない
    if (error instanceof StegoError && error.code === 'no-data' && failure.code === 'limit') throw failure
    throw error
  }
}

async function decodeForReading(input: Uint8Array, codec: ImageCodec): Promise<RgbaImage> {
  // 投稿先のサイトが変換しうる形式を受け付ける
  return flatten(await decodePixels(input, ['PNG', 'JPEG', 'WebP', 'AVIF'], codec), [255, 255, 255])
}

async function decodePixels(input: Uint8Array, formats: ImageFormat[], codec: ImageCodec): Promise<RgbaImage> {
  const image = checkInput(input)
  const format = detectFormat(image)
  if (format === null || !formats.includes(format)) {
    throw new StegoError('unsupported', `対応していない画像形式です(SNS モードで使えるのは ${formats.join('、')})`)
  }
  // 環境ごとの復号器に渡す前に、ファイルモードと同じ構造と資源の検査をする
  checkBeforeDecoding(image, format)
  return codec.decode(image)
}

/**
 * 画像の種類を見分ける。透過した部分は白として扱う。
 * 種類は注意の表示に使うだけなので、復号できなければ null を返し、処理は止めない。
 */
export async function identify(image: Uint8Array, codec: ImageCodec): Promise<ImageKind | null> {
  try {
    return classify(measureTraits(flatten(await decodePixels(image, ['PNG', 'JPEG'], codec), [255, 255, 255])))
  } catch (error) {
    if (error instanceof StegoError) return null
    throw error
  }
}

// ---- SNS モード ----

export interface SnsImageOptions {
  codec: ImageCodec
  /** 色の変化が増えても、復元しやすさを優先する */
  robust?: boolean
  /** 画質と引き換えに、入る量を増やす */
  override?: boolean
  /** 長辺をこの長さまで縮小する */
  maxEdge?: number
  /** 透過画像に合成する背景色 */
  background?: readonly [number, number, number]
}

export interface SnsEmbedOptions extends SnsImageOptions {
  passphrase: Passphrase
}

interface SnsOutput {
  image: Uint8Array
  notices: string[]
  /** 使った強さの段階。1 が最も弱く、画像の変化が小さい */
  strength: number
  /** 強さの段階の数 */
  levels: number
  /** 縮小と再圧縮を模した変換の後に、復元できたか */
  simulation: SimulationRow[]
}

export type SnsEmbedResult = EmbedResult & SnsOutput

async function openSnsImage(input: Uint8Array, options: SnsImageOptions): Promise<RgbaImage> {
  const pixels = flatten(await decodePixels(input, ['PNG', 'JPEG'], options.codec), options.background)
  return options.maxEdge === undefined ? pixels : limitEdge(pixels, options.maxEdge)
}

/** 通常の埋め込みに使える格子とフレームの長さ。使えない画像では null */
function naturalSpace(pixels: RgbaImage) {
  const grid = snsGrid(pixels)
  const sizes = grid === null ? [] : frameSizes(grid)
  return grid === null || sizes.length === 0 ? null : { grid, sizes, ...snsLimits(grid, sizes) }
}

/** オーバーライドに使える格子とフレームの長さ。使えない画像では null */
function overrideSpace(pixels: RgbaImage, robust = false) {
  for (const density of robust ? [COARSE] : [FINE, COARSE]) {
    const grid = overrideGrid(pixels, density)
    const sizes = grid === null ? [] : overrideSizes(grid, density)
    if (grid !== null && sizes.length > 0) return { density, grid, sizes, capacity: sizes.at(-1)! - FRAME_OVERHEAD }
  }
  return null
}

function tooSmall(): StegoError {
  return new StegoError('capacity', `画像が小さすぎるか細長すぎます(長辺が ${MIN_EDGE}px 以上必要)`)
}

const sizeFor = (sizes: number[], stored: number) => sizes.find((size) => stored <= size - FRAME_OVERHEAD)

/** 埋め込み方。`steps` を弱いほうから試し、必要な変換すべてに耐えたところで止める */
interface Method {
  steps: number[]
  /** 強さの全段階。何段階目を使ったかを報告するのに使う */
  levels: number[]
  embed(step: number): RgbaImage
  measure(image: RgbaImage, step: number): Measurement
}

function naturalMethod(pixels: RgbaImage, grid: Grid, frameFor: (step: number) => Uint8Array, robust = false): Method {
  const embedded = (step: number) => ({ grid, step, frame: frameFor(step) })
  return {
    steps: robust ? STEPS.slice(1) : STEPS.slice(0, 2),
    levels: STEPS,
    embed: (step) => embedFrame(pixels, embedded(step)),
    measure: (image, step) => measure(image, embedded(step)),
  }
}

/** 必ず耐えるようにする変換。`robust` でなければ、小さな縮小は含めない */
const requiredFor = (robust: boolean) => ({ maxEdge = Infinity }: Transform) => robust || maxEdge >= 1080

/** 画像の変化をできるだけ抑えながら、縮小と再圧縮に耐える強さで埋め込み、JPEG にする */
async function writeSns(
  { steps, levels, ...method }: Method,
  { codec, robust = false }: SnsImageOptions,
  weakNotice = '小さく縮小されると取り出せません。避けたいときは --robust を使ってください',
): Promise<SnsOutput> {
  const isRequired = requiredFor(robust)
  for (const step of steps) {
    const image = await codec.encodeJpeg(method.embed(step))
    if (!method.measure(await codec.decode(image), step).recovered) continue
    const isLast = step === steps.at(-1)
    const simulation = await simulate(image, (posted) => method.measure(posted, step), codec, isLast ? undefined : isRequired)
    if (simulation === null) continue

    const notices = [ROUTINE_NOTICES.reencoded]
    if (simulation[0].result?.recovered === false) {
      notices.push('再圧縮だけで取り出せなくなります。もっと大きい写真を使うか、中身を減らしてください')
    } else if (!robust && simulation.some(({ result }) => result?.recovered === false)) {
      notices.push(weakNotice)
    }
    if (TRANSFORMS.some(({ transform }, i) => simulation[i].result === null && isRequired(transform))) {
      notices.push('この環境では試せない変換がありました')
    }
    if (image.length > POST_SIZE_NOTICE) {
      notices.push('2 MB を超えています。投稿できないときは --max-edge で小さくしてください')
    }
    return { image, notices, strength: levels.indexOf(step) + 1, levels: levels.length, simulation }
  }
  throw new StegoError('capacity', 'この写真には埋め込めません。中身を減らすか、別の写真を使ってください')
}

/** 再エンコードされても復元できるように、画像の青黄の色差へ埋め込む。出力は常に JPEG */
export async function embedSns(image: Uint8Array, content: Content, options: SnsEmbedOptions): Promise<SnsEmbedResult> {
  const packed = packContainer(content)
  const stored = packed.stored.length
  const pixels = await openSnsImage(image, options)
  const natural = naturalSpace(pixels)
  const extended = options.override ? overrideSpace(pixels, options.robust) : null
  const limit = Math.max(natural?.capacity ?? 0, extended?.capacity ?? 0)
  if (limit === 0) throw tooSmall()

  const overrideSize = extended === null ? undefined : sizeFor(extended.sizes, stored)
  if (extended !== null && overrideSize !== undefined) {
    const { density, grid } = extended
    const frame = await buildFrame(grid, overrideSize, packed, options.passphrase, randomBytes(SALT_BYTES))
    // `--robust` にすると入る量が減るので、今の内容が入るときだけ勧める
    const robustLimit = Math.max(natural?.capacity ?? 0, overrideSpace(pixels, true)?.capacity ?? 0)
    const reduced = `避けたいときは、中身を圧縮後で ${robustLimit.toLocaleString('en-US')} バイトまでに減らして --robust を使ってください`
    const weakNotice = stored <= robustLimit ? undefined : `小さく縮小されると取り出せません${robustLimit > 0 ? `。${reduced}` : ''}`
    const output = await writeSns(overrideMethod(pixels, density, grid, frame), options, weakNotice)
    await verify(output.image, content, { passphrase: options.passphrase, codec: options.codec })
    output.notices.push(OVERRIDE_NOTICE)
    return { ...output, stored, capacity: limit, recommended: limit }
  }

  const size = natural === null ? undefined : sizeFor(natural.sizes, stored)
  if (natural === null || size === undefined) throw doesNotFit(stored, limit)
  const { grid, recommended } = natural
  const frame = await buildFrame(grid, size, packed, options.passphrase, randomBytes(SALT_BYTES))
  const output = await writeSns(naturalMethod(pixels, grid, () => frame, options.robust), options)
  await verify(output.image, content, { passphrase: options.passphrase, codec: options.codec })
  if (stored > recommended) output.notices.push('埋め込む量が多いので、色が少し変わります')
  return { ...output, stored, capacity: limit, recommended }
}

/** 白や黒の画素がこの割合を超えたら、明るさの両端を空ける。動かせない画素が多いと、読み違いが増えるため */
const CLIPPED_LIMIT = 0.05
/** 空ける幅。埋め込みで変わる明るさの標準偏差の何倍か */
const HEADROOM = 2

function overrideMethod(image: RgbaImage, density: Density, grid: Grid, frame: Uint8Array): Method {
  const isClipped = measureTraits(image).clipped >= CLIPPED_LIMIT
  const room = (step: number) => Math.round(HEADROOM * expectedChange(grid, density, frame.length, step))
  return {
    steps: worthwhileSteps(grid, density, frame.length),
    levels: OVERRIDE_STEPS,
    embed: (step) => embedOverrideFrame(isClipped ? addHeadroom(image, room(step)) : image, { density, grid, step, frame }),
    measure: (posted, step) => measureOverride(posted, { density, grid, step, frame }),
  }
}

export interface SnsCapacity {
  /** 格納できるコンテナ(圧縮後)の最大バイト数 */
  capacity: number
  /** これを超えると、色の変化が目立ちやすくなる注意を表示するバイト数 */
  recommended: number
  /** オーバーライドを使った場合の上限。通常より少なければ、通常と同じ */
  overrideCapacity: number
}

/** 変化の量は、ブロックあたりの符号のビット数で決まる。8 ビットまでを目立ちにくい目安とする */
function snsLimits({ columns, rows }: Grid, sizes: number[]): { capacity: number; recommended: number } {
  const natural = sizes.filter((size) => size * 16 <= columns * rows * 8)
  const container = (size: number | undefined) => (size === undefined ? 0 : size - FRAME_OVERHEAD)
  return { capacity: container(sizes.at(-1)), recommended: container(natural.at(-1)) }
}

export async function capacitySns(image: Uint8Array, options: SnsImageOptions): Promise<SnsCapacity> {
  const pixels = await openSnsImage(image, options)
  const natural = naturalSpace(pixels)
  const extended = Math.max(natural?.capacity ?? 0, overrideSpace(pixels, options.robust)?.capacity ?? 0)
  if (options.override && extended > 0) return { capacity: extended, recommended: extended, overrideCapacity: extended }
  if (extended === 0) throw tooSmall()
  // 細長い画像では、オーバーライドだけが使えることがある
  return { capacity: natural?.capacity ?? 0, recommended: natural?.recommended ?? 0, overrideCapacity: extended }
}

/** 試験画像に入れるフレームの長さ。短文を入れた場合に近い */
const PROBE_SIZE = 192

/** 投稿先で復元できるかを調べる試験画像を作る */
export async function makeProbe(image: Uint8Array, options: SnsImageOptions): Promise<SnsOutput> {
  const pixels = await openSnsImage(image, options)
  const natural = naturalSpace(pixels)
  if (natural === null) throw tooSmall()
  const size = Math.min(PROBE_SIZE, natural.sizes.at(-1)!)
  return writeSns(naturalMethod(pixels, natural.grid, (step) => probeFrame(natural.grid, size, step), options.robust), options)
}

export interface ProbeReport extends Measurement {
  format: ImageFormat
  width: number
  height: number
  /** 強さの段階。試験画像と認められなければ null で、その場合の誤り率に意味はない */
  strength: number | null
}

export async function inspectProbe(image: Uint8Array, codec: ImageCodec): Promise<ProbeReport> {
  const pixels = await decodeForReading(image, codec)
  const base = { format: detectFormat(image)!, width: pixels.width, height: pixels.height }
  const reading = readProbe(pixels)
  if (reading === null) return { ...base, strength: null, recovered: false, errorRate: 0.5 }
  const { step, recovered, errorRate } = reading
  return { ...base, strength: STEPS.indexOf(step) + 1, recovered, errorRate }
}
