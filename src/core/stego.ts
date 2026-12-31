import { equal } from './bytes.ts'
import { packContainer, type StegoFile } from './container.ts'
import { MAX_INPUT_BYTES, type Cover, type CoverOptions, type Elements } from './cover.ts'
import { randomBytes, SALT_BYTES, secretStream, type Passphrase } from './crypto.ts'
import { StegoError } from './errors.ts'
import { embedElements, extractElements, maxStored, usedBits } from './file-mode.ts'
import { checkBeforeDecoding, detectFormat, type ImageFormat } from './image-info.ts'
import { classify, headroomFor, measureTraits, type ImageKind } from './image-kind.ts'
import { isJpeg } from './jpeg/codec.ts'
import { openJpegCover, readJpegElements } from './jpeg/cover.ts'
import { isPng } from './png/codec.ts'
import { openPngCover, readPngElements } from './png/cover.ts'
import { buildFrame } from './sns/frame.ts'
import type { ImageCodec, RgbaImage } from './sns/image.ts'
import { LOW_RESOLUTION, STANDARD, type Profile } from './sns/qim.ts'
import { measure, probeFrame, readProbe, type Embedded, type Measurement } from './sns/simulate.ts'
import {
  addHeadroom,
  demodulate,
  embedFrame,
  flatten,
  limitEdge,
  openCandidates,
  snsCapacity,
  snsGrid,
} from './sns/sns-mode.ts'
import type { StcRunner } from './stc.ts'

export type { StegoFile } from './container.ts'
export type { CoverOptions } from './cover.ts'
export type { Passphrase } from './crypto.ts'
export { StegoError, type StegoErrorCode } from './errors.ts'
export type { ImageKind } from './image-kind.ts'
export type { ImageCodec, RgbaImage } from './sns/image.ts'
export type { StcRunner } from './stc.ts'
export { simulate, type Embedded, type SimulationRow } from './sns/simulate.ts'

/** コンテナの管理情報: 個数 2 B、名前長 2 B、名前 1 B 以上、サイズ 4 B */
const MIN_CONTAINER = 9

/** これを超えると、投稿時の制限に触れうる(§9.1) */
const POST_SIZE_NOTICE = 2_000_000

/** Node の Buffer は slice の意味が違うので、素の Uint8Array として扱う */
function checkInput(image: Uint8Array): Uint8Array {
  if (image.length > MAX_INPUT_BYTES) throw new StegoError('limit', '画像ファイルが大きすぎます')
  return new Uint8Array(image.buffer, image.byteOffset, image.length)
}

/** コンテナ化と圧縮の後のバイト数 */
export function storedSize(files: StegoFile[], maxUnpacked?: number): number {
  return packContainer(files, maxUnpacked).stored.length
}

function doesNotFit(stored: number, limit: number): StegoError {
  const bytes = (value: number) => `${value.toLocaleString('en-US')} バイト`
  return new StegoError('capacity', `画像に入りきりません(圧縮後 ${bytes(stored)}、上限 ${bytes(limit)})`)
}

// ---- ファイルモード ----

export interface EmbedOptions extends CoverOptions {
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
}

export interface CapacityResult {
  /** 格納できるコンテナ(圧縮後)の最大バイト数 */
  capacity: number
  /** これを超えると、変更が目立ちやすくなる注意を表示するバイト数 */
  recommended: number
  notices: string[]
}

function unknownFormat(): StegoError {
  return new StegoError('unsupported', '対応していない画像形式です(ファイルモードは PNG と JPEG のみ)')
}

function openCover(input: Uint8Array, options: CoverOptions): Cover {
  const image = checkInput(input)
  if (isPng(image)) return openPngCover(image, options)
  if (isJpeg(image)) return openJpegCover(image, options)
  throw unknownFormat()
}

function readElements(input: Uint8Array): Elements {
  const image = checkInput(input)
  if (isPng(image)) return readPngElements(image)
  if (isJpeg(image)) return readJpegElements(image)
  throw unknownFormat()
}

/** 画像に入る量を調べる。実際に入るかは `storedSize(files) <= capacity` で判断できる */
export function capacity(image: Uint8Array, options: CoverOptions = {}): CapacityResult {
  const cover = openCover(image, options)
  const largest = maxStored(cover)
  const limit = largest < MIN_CONTAINER ? 0 : largest
  const recommended = Math.max(0, Math.floor((cover.bitNotice - usedBits(0)) / 8))
  return { capacity: limit, recommended: Math.min(limit, recommended), notices: cover.notices }
}

export async function embed(image: Uint8Array, files: StegoFile[], options: EmbedOptions): Promise<EmbedResult> {
  const packed = packContainer(files, options.maxUnpacked)
  const stored = packed.stored.length
  const cover = openCover(image, options)
  const limit = maxStored(cover)
  if (limit < MIN_CONTAINER) throw new StegoError('capacity', '画像が小さすぎるか平坦すぎて、データを入れられません')
  if (stored > limit) throw doesNotFit(stored, limit)

  const salt = randomBytes(SALT_BYTES)
  const change = await embedElements(cover, cover.costs(), packed, options.passphrase, salt, options.stc)
  const output = cover.write(change, secretStream())
  await verify(output, files, { passphrase: options.passphrase, maxUnpacked: options.maxUnpacked })

  const notices = [...cover.notices]
  if (options.kind === 'line-art') {
    notices.push('白黒の線画などは、べた塗りの中のわずかな変更も目立ちやすく、ファイルモードには写真のほうが向いています')
  }
  if (usedBits(stored) > cover.bitNotice) {
    notices.push('埋め込み量が多めです。画質の変化とファイルサイズの増加が目立ちやすくなります')
  }
  return { image: output, notices, stored, capacity: limit }
}

/** 書き出す内容から実際に取り出し、入力と一致することを確かめる */
async function verify(output: Uint8Array, files: StegoFile[], options: ExtractOptions): Promise<void> {
  let restored: StegoFile[] = []
  try {
    restored = await extract(output, options)
  } catch {
    // 下の比較で失敗として扱う
  }
  const same =
    restored.length === files.length &&
    files.every((file, i) => file.name === restored[i].name && equal(file.data, restored[i].data))
  if (!same) throw new StegoError('internal', '自己検証に失敗しました。出力は作成していません')
}

// ---- 抽出(両モード共通) ----

export interface ExtractOptions {
  passphrase: Passphrase
  maxUnpacked?: number
  /** 渡すと、ファイルモードで取り出せなかったときに SNS モードも試す */
  codec?: ImageCodec
}

export async function extract(image: Uint8Array, options: ExtractOptions): Promise<StegoFile[]> {
  const { passphrase, maxUnpacked, codec } = options
  let failure: StegoError
  try {
    return await extractElements(readElements(image), passphrase, maxUnpacked)
  } catch (error) {
    if (!(error instanceof StegoError) || codec === undefined) throw error
    failure = error
  }
  try {
    return await openCandidates(demodulate(await decodeForReading(image, codec)), passphrase, maxUnpacked)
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

export type SnsProfile = 'standard' | 'low-resolution'

const SNS_PROFILES: Record<SnsProfile, Profile> = { standard: STANDARD, 'low-resolution': LOW_RESOLUTION }

export interface SnsImageOptions {
  codec: ImageCodec
  /** 省略すると、入るなら低解像度向け、入らなければ標準を使う */
  profile?: SnsProfile
  /** 長辺をこの長さまで縮小する */
  maxEdge?: number
  /** 透過画像に合成する背景色 */
  background?: readonly [number, number, number]
  /** true なら輝度を 16〜239 に圧縮し、false なら何もしない。省略すると、画像の種類に応じて決める */
  headroom?: boolean
  /** 画像の種類。省略すると見分ける */
  kind?: ImageKind
}

/** `headroom: true` のときに両端に空ける幅 */
const MANUAL_HEADROOM = 16

export interface SnsEmbedOptions extends SnsImageOptions {
  passphrase: Passphrase
}

interface SnsOutput {
  image: Uint8Array
  notices: string[]
  profile: SnsProfile
  /** `simulate` に渡す、埋め込んだ内容の控え */
  embedded: Embedded
  kind: ImageKind
}

export type SnsEmbedResult = EmbedResult & SnsOutput

/** 埋め込む直前の画素と、そこまでに行ったこと */
interface Prepared {
  pixels: RgbaImage
  kind: ImageKind
  notices: string[]
}

/** 画像の種類に合わせて、変更の余地を作る */
function prepare(image: RgbaImage, { headroom, kind: chosen }: SnsImageOptions): Prepared {
  const traits = measureTraits(image)
  const kind = chosen ?? classify(traits)
  const automatic = headroom === undefined ? headroomFor(kind, traits) : 0
  const pixels = addHeadroom(image, headroom === true ? MANUAL_HEADROOM : automatic)
  const notices =
    automatic === 0 ? [] : ['白や黒の部分が多い画像なので、復元しやすいようにコントラストをわずかに下げました。避けるには --no-headroom を指定してください']
  return { pixels, kind, notices }
}

async function openSnsImage(input: Uint8Array, options: SnsImageOptions): Promise<RgbaImage> {
  let pixels = flatten(await decodePixels(input, ['PNG', 'JPEG'], options.codec), options.background)
  if (options.maxEdge !== undefined) pixels = limitEdge(pixels, options.maxEdge)
  return pixels
}

function chooseProfile(image: RgbaImage, stored: number, requested?: SnsProfile): SnsProfile {
  const names: SnsProfile[] = requested === undefined ? ['low-resolution', 'standard'] : [requested]
  const limits = names.map((name) => snsCapacity(image, SNS_PROFILES[name]))
  const fits = limits.findIndex((limit) => stored <= limit)
  if (fits >= 0) return names[fits]
  const largest = Math.max(...limits)
  if (largest >= MIN_CONTAINER) throw doesNotFit(stored, largest)
  const edge = Math.min(...names.map((name) => SNS_PROFILES[name].longBlocks * 8))
  throw new StegoError('capacity', `画像が小さすぎるか細長すぎます(長辺が ${edge}px 以上必要)`)
}

/** フレームを埋め込んで JPEG にし、変換なしで読み戻せることまで確かめる */
async function writeSns(
  { pixels, kind, notices: preparation }: Prepared,
  name: SnsProfile,
  codec: ImageCodec,
  makeFrame: (profile: Profile, grid: Embedded['grid']) => Uint8Array | Promise<Uint8Array>,
): Promise<SnsOutput> {
  const profile = SNS_PROFILES[name]
  const grid = snsGrid(pixels, profile)
  if (grid === null) throw new RangeError('SNS: 格子を作れない')
  const embedded = { profile, grid, frame: await makeFrame(profile, grid) }
  const image = await codec.encodeJpeg(embedFrame(pixels, embedded))
  if (!measure(await codec.decode(image), embedded).recovered) {
    throw new StegoError(
      'capacity',
      'この画像には安定して埋め込めません。白や黒で塗りつぶされた部分が多い場合は --headroom を試してください',
    )
  }
  const notices = [...preparation, 'EXIF、カラープロファイル、来歴情報、HDR のゲインマップなどは出力に含まれません']
  if (image.length > POST_SIZE_NOTICE) {
    notices.push('出力が 2 MB を超えています。投稿先の制限に触れる場合は --max-edge で縮小してください')
  }
  return { image, notices, profile: name, embedded, kind }
}

/** 再エンコードされても復元できるように、画像の低周波成分へ埋め込む。出力は常に JPEG */
export async function embedSns(image: Uint8Array, files: StegoFile[], options: SnsEmbedOptions): Promise<SnsEmbedResult> {
  const packed = packContainer(files)
  const stored = packed.stored.length
  const pixels = await openSnsImage(image, options)
  const name = chooseProfile(pixels, stored, options.profile)
  const output = await writeSns(prepare(pixels, options), name, options.codec, (profile, grid) =>
    buildFrame(profile, grid, packed, options.passphrase, randomBytes(SALT_BYTES)),
  )
  await verify(output.image, files, { passphrase: options.passphrase, codec: options.codec })

  if (name === 'standard' && options.profile === undefined) {
    output.notices.push('内容が多いため標準プロファイルを使いました。小さく縮小されると復元できないことがあります')
  }
  return { ...output, stored, capacity: snsCapacity(pixels, SNS_PROFILES[name]) }
}

export interface SnsCapacity extends Record<SnsProfile, number> {
  /** 埋め込むときに使う種類。背景の合成と縮小の後の画像で決まる */
  kind: ImageKind
}

/** SNS モードで格納できるコンテナ(圧縮後)の最大バイト数。使えないプロファイルは 0 */
export async function capacitySns(image: Uint8Array, options: SnsImageOptions): Promise<SnsCapacity> {
  const pixels = await openSnsImage(image, options)
  return {
    kind: options.kind ?? classify(measureTraits(pixels)),
    standard: Math.max(0, snsCapacity(pixels, STANDARD)),
    'low-resolution': Math.max(0, snsCapacity(pixels, LOW_RESOLUTION)),
  }
}

/** 投稿先で復元できるかを調べる試験画像を作る。既定は低解像度向け */
export async function makeProbe(image: Uint8Array, options: SnsImageOptions): Promise<SnsOutput> {
  const pixels = await openSnsImage(image, options)
  const name = chooseProfile(pixels, MIN_CONTAINER, options.profile)
  return writeSns(prepare(pixels, options), name, options.codec, probeFrame)
}

export interface ProbeReport extends Measurement {
  format: ImageFormat
  width: number
  height: number
  /** 試験画像と認められなければ null。その場合の誤り率に意味はない */
  profile: SnsProfile | null
}

export async function inspectProbe(image: Uint8Array, codec: ImageCodec): Promise<ProbeReport> {
  const pixels = await decodeForReading(image, codec)
  const base = { format: detectFormat(image)!, width: pixels.width, height: pixels.height }
  const reading = readProbe(pixels)
  if (reading === null) return { ...base, profile: null, recovered: false, errorRate: 0.5 }
  const profile = reading.profile === STANDARD ? 'standard' : 'low-resolution'
  return { ...base, profile, recovered: reading.recovered, errorRate: reading.errorRate }
}
