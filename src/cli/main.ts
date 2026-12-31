#!/usr/bin/env node
import { createInterface } from 'node:readline/promises'
import { safeFileNames } from '../core/filename.ts'
import {
  capacity,
  capacitySns,
  embed,
  embedSns,
  extract,
  identify,
  inspectProbe,
  makeProbe,
  simulate,
  StegoError,
  storedSize,
  type Embedded,
  type ImageKind,
  type SnsImageOptions,
  type SnsProfile,
} from '../core/stego.ts'
import {
  parseCli,
  rejectOtherMode,
  UsageError,
  type CapacityArgs,
  type EmbedArgs,
  type ExtractArgs,
  type KindArgs,
  type Mode,
  type ProbeMakeArgs,
  type SnsArgs,
} from './args.ts'
import {
  assertOutputAbsent,
  checkJpegExtension,
  checkOutputExtension,
  readImageFile,
  readInputFiles,
  writeExtractedFiles,
  writeOutputFile,
} from './files.ts'
import { InterruptError, resolvePassphrase } from './passphrase.ts'
import { sharpCodec } from './sharp-codec.ts'
import { NodeStcPool } from './stc-pool.ts'

const VERSION = '0.1.0'

const USAGE = `使い方:
  stego embed <画像> <ファイル...> -o <出力> [--mode file|sns]
  stego extract <画像> [-d <フォルダー>]
  stego capacity <画像> [ファイル...]
  stego probe make <画像> -o <出力.jpg>
  stego probe read <画像>
  stego --help | --version

パスフレーズ(embed と extract):
  --pass-file <パス>    UTF-8 のテキストファイルから読む(4 KiB まで、BOM なし、末尾の改行は 1 個だけ除く)
  --no-passphrase       パスフレーズなし(誰でも取り出せる)
  どちらも指定しない場合は端末で尋ねる(入力は表示しない)

embed:
  -o, --output <出力>   出力画像。既存のファイルは上書きしない
  --mode file|sns       file: ファイルのまま送る。大容量だが、再圧縮や縮小で失われる
                        sns:  再エンコードするサイトに投稿する。1 KB 前後まで。出力は JPEG
                        省略すると尋ねる(対話できない環境ではエラー)

extract:
  -d, --dir <フォルダー>  保存先(既定は現在のフォルダー)

ファイルモード(embed、capacity):
  --strip-extras        副画像や動画など、主画像以外のデータを捨てる
  --strip-metadata      表示に必要な情報以外のメタデータを除く
  --discard-provenance  C2PA の来歴情報を捨てる

画像の種類(embed、capacity、probe make):
  --kind auto|photo|illustration|line-art
                        既定は自動判定。種類に合わせて注意を表示し、SNS モードでは
                        白や黒の多い画像のコントラストをわずかに下げて復元しやすくする

SNS モード(embed、capacity、probe make):
  --profile standard|low-resolution   既定は自動(入るなら縮小に強い low-resolution)
  --max-edge <px>       長辺をこの長さまで縮小してから埋め込む
  --background <色>     透過画像に合成する背景色(例: #ffffff)
  --headroom            画像の種類によらず、コントラストをはっきり下げて復元しやすくする
  --no-headroom         コントラストを自動でも下げない
  --no-simulate         埋め込み後の模擬変換(縮小と再圧縮の試験)を省く
`

const FILE_MODE_NOTES = [
  '出力は「ファイル」として送ってください。コピー&ペースト、編集後の保存、画像の自動最適化で失われます',
  '元画像を公開したり使い回したりしないでください。比較すると変更箇所がわかります',
]

const PNG_NOTE = 'JPEG から変換した PNG を使うと、JPEG の痕跡との食い違いが手がかりになりえます'

const SNS_MODE_NOTES = [
  '投稿後に、自分で画像を取得し直して復元できるか確かめてください。模擬変換の結果は実際のサイトでの成功を保証しません',
  '投稿時に切り抜かず、取り出すときは原寸に近い画像を保存してください',
  '元画像を公開したり使い回したりしないでください。比較すると変更箇所がわかります',
]

const KIND_NAMES: Record<ImageKind, string> = {
  photo: '写真(濃淡の細かい絵を含む)',
  illustration: 'べた塗りの多いイラスト',
  'line-art': '白黒の線画や文字',
}

const PROFILE_NAMES: Record<SnsProfile, string> = { standard: '標準', 'low-resolution': '低解像度向け' }

function print(line: string): void {
  process.stdout.write(`${line}\n`)
}

function note(line: string): void {
  process.stderr.write(`${line}\n`)
}

function count(value: number): string {
  return value.toLocaleString('en-US')
}

function percent(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`
}

function printableName(name: string): string {
  return name.replace(/[\u0000-\u001F\u007F-\u009F\u200E\u200F\u2028\u2029\u202A-\u202E\u2066-\u2069]/g, '')
}

async function chooseMode(): Promise<Mode> {
  if (process.stdin.isTTY !== true || process.stdout.isTTY !== true) {
    throw new UsageError('--mode を指定してください(対話できない環境では file か sns を指定)')
  }
  const rl = createInterface({ input: process.stdin, output: process.stderr })
  const closed = new Promise<never>((_, reject) => {
    rl.once('close', () => reject(new UsageError('--mode を指定してください')))
  })
  try {
    for (;;) {
      const answer = await Promise.race([
        rl.question('画像の使い方を選んでください:\n1) ファイルのまま送る\n2) SNS に投稿する\n番号: '),
        closed,
      ])
      const value = answer.trim()
      if (value === '1') return 'file'
      if (value === '2') return 'sns'
      note('1 か 2 を入力してください')
    }
  } finally {
    rl.close()
  }
}

function snsOptions({ profile, maxEdge, background, headroom, kind }: SnsArgs & KindArgs): SnsImageOptions {
  return { codec: sharpCodec, profile, maxEdge, background, headroom, kind }
}

function printKind(kind: ImageKind | null, chosen: ImageKind | undefined): void {
  if (kind !== null) print(`画像の種類: ${KIND_NAMES[kind]}${chosen === undefined ? '' : '(指定)'}`)
}

async function printSimulation(image: Uint8Array, embedded: Embedded): Promise<void> {
  print('模擬変換(結果 / 訂正前の誤り率):')
  for (const { name, result } of await simulate(image, embedded, sharpCodec)) {
    const verdict = result === null ? '試験できない' : result.recovered ? '復元できた  ' : '復元できない'
    print(`  ${verdict}  ${(result === null ? '' : percent(result.errorRate)).padStart(6)}  ${name}`)
  }
}

async function runEmbed(args: EmbedArgs): Promise<number> {
  await assertOutputAbsent(args.output)
  const mode = args.mode ?? (await chooseMode())
  rejectOtherMode(mode, args.given)
  const image = await readImageFile(args.image)
  if (mode === 'sns') checkJpegExtension(args.output)
  else checkOutputExtension(image, args.output)
  const files = await readInputFiles(args.files)
  const passphrase = await resolvePassphrase('embed', args)

  if (mode === 'file') {
    const stc = new NodeStcPool()
    const kind = args.kind ?? (await identify(image, sharpCodec))
    const result = await embed(image, files, { passphrase, ...args, kind, stc }).finally(() => stc.close())
    await writeOutputFile(args.output, result.image)
    print(`出力: ${args.output}`)
    printKind(kind, args.kind)
    print(`埋め込み量: ${count(result.stored)} / ${count(result.capacity)} バイト`)
    const isPng = args.output.toLowerCase().endsWith('.png')
    for (const line of [...result.notices, ...FILE_MODE_NOTES, ...(isPng ? [PNG_NOTE] : [])]) note(`注意: ${line}`)
    return 0
  }

  const result = await embedSns(image, files, { passphrase, ...snsOptions(args) })
  await writeOutputFile(args.output, result.image)
  print(`出力: ${args.output}(${count(result.image.length)} バイト)`)
  printKind(result.kind, args.kind)
  print(`埋め込み量: ${count(result.stored)} / ${count(result.capacity)} バイト(${PROFILE_NAMES[result.profile]})`)
  if (args.simulate) await printSimulation(result.image, result.embedded)
  for (const line of [...result.notices, ...SNS_MODE_NOTES]) note(`注意: ${line}`)
  return 0
}

async function runExtract(args: ExtractArgs): Promise<number> {
  const image = await readImageFile(args.image)
  const passphrase = await resolvePassphrase('extract', args)
  const files = await extract(image, { passphrase, codec: sharpCodec })
  const names = safeFileNames(files.map((file) => file.name))
  await writeExtractedFiles(args.dir, files, names)

  for (const [i, file] of files.entries()) {
    print(`${names[i]}: ${count(file.data.length)} バイト`)
    if (file.name !== names[i]) note(`ファイル名を無害化しました: ${printableName(file.name)} → ${names[i]}`)
  }
  return 0
}

async function runCapacity(args: CapacityArgs): Promise<number> {
  const image = await readImageFile(args.image)
  const stored = args.files.length === 0 ? null : storedSize(await readInputFiles(args.files))
  const verdict = (limit: number) => (stored === null ? '' : stored <= limit ? ' → 入ります' : ' → 入りません')
  let largest = -1
  let failure: unknown

  const kind = args.kind ?? (await identify(image, sharpCodec))
  printKind(kind, args.kind)
  if (stored !== null) print(`ファイルの圧縮後のサイズ: ${count(stored)} バイト`)
  try {
    const result = capacity(image, args)
    largest = result.capacity
    print(`ファイルモード: 最大 ${count(result.capacity)} バイト${verdict(result.capacity)}`)
    print(`  目立ちにくい目安: ${count(result.recommended)} バイト`)
    for (const line of result.notices) note(`注意: ${line}`)
  } catch (error) {
    if (!(error instanceof StegoError)) throw error
    failure = error
    print(`ファイルモード: 使えません(${error.message})`)
  }
  try {
    const limits = await capacitySns(image, snsOptions(args))
    // 背景の合成や縮小で、種類が変わることがある
    if (limits.kind !== kind) print(`SNS モードでの種類: ${KIND_NAMES[limits.kind]}`)
    for (const name of ['low-resolution', 'standard'] as const) {
      const limit = limits[name]
      if (args.profile !== undefined && args.profile !== name) continue
      largest = Math.max(largest, limit)
      print(`SNS モード(${PROFILE_NAMES[name]}): 最大 ${count(limit)} バイト${verdict(limit)}`)
    }
  } catch (error) {
    if (!(error instanceof StegoError)) throw error
    if (failure !== undefined) throw error
    print(`SNS モード: 使えません(${error.message})`)
  }
  return stored !== null && stored > largest ? 1 : 0
}

async function runProbeMake(args: ProbeMakeArgs): Promise<number> {
  await assertOutputAbsent(args.output)
  checkJpegExtension(args.output)
  const result = await makeProbe(await readImageFile(args.image), snsOptions(args))
  await writeOutputFile(args.output, result.image)
  print(`試験画像: ${args.output}(${PROFILE_NAMES[result.profile]}プロファイル)`)
  printKind(result.kind, args.kind)
  if (args.simulate) await printSimulation(result.image, result.embedded)
  for (const line of result.notices) note(`注意: ${line}`)
  note('この画像を投稿し、サイトから取得し直した画像を stego probe read で調べてください')
  note('サムネイル、通常表示、原寸、ダウンロードで結果が変わることがあります。別々に調べてください')
  return 0
}

async function runProbeRead(path: string): Promise<number> {
  const image = await readImageFile(path)
  const report = await inspectProbe(image, sharpCodec)
  print(`画像: ${report.format} ${report.width}×${report.height}、${count(image.length)} バイト`)
  if (report.profile === null) {
    print('結果: 試験画像の埋め込みを検出できませんでした(試験画像ではないか、変換で失われています)')
    return 1
  }
  print(`プロファイル: ${PROFILE_NAMES[report.profile]}`)
  print(`訂正前の誤り率: ${percent(report.errorRate)}`)
  print(`結果: ${report.recovered ? '復元できました' : '復元できませんでした'}`)
  note('この結果は、試したプロファイルと取得方法についてだけ当てはまります')
  return report.recovered ? 0 : 1
}

function reportError(error: unknown): number {
  if (error instanceof InterruptError) return 130
  if (error instanceof UsageError) {
    note(error.message)
    return 2
  }
  if (error instanceof StegoError) {
    note(error.message)
    return error.code === 'input' ? 2 : 1
  }
  note(`内部エラー: ${error instanceof Error ? error.message : String(error)}`)
  return 1
}

async function run(argv: string[]): Promise<number> {
  try {
    const args = parseCli(argv)
    switch (args.command) {
      case 'help':
        process.stdout.write(USAGE)
        return 0
      case 'version':
        print(VERSION)
        return 0
      case 'embed':
        return await runEmbed(args)
      case 'extract':
        return await runExtract(args)
      case 'capacity':
        return await runCapacity(args)
      case 'probe-make':
        return await runProbeMake(args)
      case 'probe-read':
        return await runProbeRead(args.image)
    }
  } catch (error) {
    return reportError(error)
  }
}

process.exitCode = await run(process.argv.slice(2))
