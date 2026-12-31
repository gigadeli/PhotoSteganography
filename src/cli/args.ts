import { parseArgs } from 'node:util'
import type { ImageKind } from '../core/stego.ts'

/** コマンドラインの使い方の誤り(終了コード 2) */
export class UsageError extends Error {}

export type Mode = 'file' | 'sns'

export interface PassArgs {
  passFile: string | undefined
  noPassphrase: boolean
}

export interface CoverArgs {
  stripExtras: boolean
  stripMetadata: boolean
  discardProvenance: boolean
}

export interface SnsArgs {
  robust: boolean
  maxEdge: number | undefined
  background: [number, number, number] | undefined
  /** 画質と引き換えに、入る量を大きく増やす。probe make では常に false */
  override: boolean
}

export interface KindArgs {
  /** 指定がなければ undefined(見分ける) */
  kind: ImageKind | undefined
}

export interface EmbedArgs extends PassArgs, CoverArgs, SnsArgs, KindArgs {
  command: 'embed'
  image: string
  /** `text` があれば空 */
  files: string[]
  text: string | undefined
  output: string
  mode: Mode | undefined
  /** 指定されたオプションの名前。モードを決めた後の検査に使う */
  given: string[]
}

export interface ExtractArgs extends PassArgs {
  command: 'extract'
  image: string
  dir: string
}

export interface CapacityArgs extends CoverArgs, SnsArgs, KindArgs {
  command: 'capacity'
  image: string
  files: string[]
  text: string | undefined
}

export interface ProbeMakeArgs extends SnsArgs {
  command: 'probe-make'
  image: string
  output: string
}

export interface ProbeReadArgs {
  command: 'probe-read'
  image: string
}

export type CliArgs =
  | { command: 'help' }
  | { command: 'version' }
  | EmbedArgs
  | ExtractArgs
  | CapacityArgs
  | ProbeMakeArgs
  | ProbeReadArgs

const text = { type: 'string' } as const
const flag = { type: 'boolean' } as const

const OUTPUT_OPTIONS = { output: { type: 'string', short: 'o' } } as const
const PASS_OPTIONS = { 'pass-file': text, 'no-passphrase': flag }
const COVER_OPTIONS = { 'strip-extras': flag, 'strip-metadata': flag, 'discard-provenance': flag }
const SNS_OPTIONS = { robust: flag, 'max-edge': text, background: text }
const OVERRIDE_OPTIONS = { override: flag }
const KIND_OPTIONS = { kind: text }
const CONTENT_OPTIONS = { text }

type Values = Record<string, string | boolean | undefined>

/** コマンドが受け付けるオプションだけを読む。`--help` が付いていれば null */
function parse(
  args: string[],
  options: Record<string, { type: 'string' | 'boolean'; short?: string }>,
): { values: Values; positionals: string[] } | null {
  try {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { ...options, help: flag } })
    return values.help === true ? null : { values: values as Values, positionals }
  } catch (error) {
    throw new UsageError(`オプションが正しくありません: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/** 値を取るオプション。空文字列は誤りとして扱う */
function value(values: Values, name: string): string | undefined {
  const given = values[name]
  if (given === '') throw new UsageError(`--${name} の値を指定してください`)
  return given as string | undefined
}

function requireOutput(values: Values): string {
  const output = value(values, 'output')
  if (output === undefined) throw new UsageError('-o / --output で出力ファイルを指定してください')
  return output
}

function requireImage(positionals: string[]): string {
  if (positionals.length === 0) throw new UsageError('画像ファイルを指定してください')
  return positionals[0]
}

function onlyImage(positionals: string[]): string {
  if (positionals.length > 1) throw new UsageError('引数が多すぎます(画像ファイルは 1 つだけ指定してください)')
  return requireImage(positionals)
}

/** 画像の後のファイルと `--text` は、どちらか一方だけを受け付ける */
function contentArgs(values: Values, positionals: string[]): { files: string[]; text: string | undefined } {
  const files = positionals.slice(1)
  const given = value(values, 'text')
  if (given !== undefined && files.length > 0) throw new UsageError('--text とファイルは同時に指定できません')
  return { files, text: given }
}

function passArgs(values: Values): PassArgs {
  const passFile = value(values, 'pass-file')
  const noPassphrase = values['no-passphrase'] === true
  if (passFile !== undefined && noPassphrase) {
    throw new UsageError('--pass-file と --no-passphrase は同時に指定できません')
  }
  return { passFile, noPassphrase }
}

function coverArgs(values: Values): CoverArgs {
  return {
    stripExtras: values['strip-extras'] === true,
    stripMetadata: values['strip-metadata'] === true,
    discardProvenance: values['discard-provenance'] === true,
  }
}

function snsArgs(values: Values): SnsArgs {
  const edge = value(values, 'max-edge')
  if (edge !== undefined && !/^[1-9]\d{0,4}$/.test(edge)) {
    throw new UsageError('--max-edge は長辺のピクセル数を指定してください')
  }
  const color = value(values, 'background')
  if (color !== undefined && !/^#?[0-9a-f]{6}$/i.test(color)) {
    throw new UsageError('--background は #ffffff のような 16 進の色を指定してください')
  }
  const rgb = color === undefined ? undefined : parseInt(color.replace('#', ''), 16)
  return {
    robust: values.robust === true,
    maxEdge: edge === undefined ? undefined : Number(edge),
    background: rgb === undefined ? undefined : [rgb >> 16, (rgb >> 8) & 255, rgb & 255],
    override: values.override === true,
  }
}

function kindArgs(values: Values): KindArgs {
  const kind = value(values, 'kind')
  if (kind === undefined || kind === 'auto') return { kind: undefined }
  if (kind !== 'photo' && kind !== 'illustration' && kind !== 'line-art') {
    throw new UsageError('--kind は auto、photo、illustration、line-art のどれかを指定してください')
  }
  return { kind }
}

/** モードと関係のないオプションは、黙って無視せずに知らせる */
export function rejectOtherMode(mode: Mode, given: string[]): void {
  const unused = Object.keys(mode === 'file' ? SNS_OPTIONS : { ...COVER_OPTIONS, ...KIND_OPTIONS })
  const wrong = given.find((name) => unused.includes(name))
  if (wrong !== undefined) throw new UsageError(`--${wrong} は --mode ${mode} では使えません`)
}

function parseEmbed(args: string[]): CliArgs {
  const parsed = parse(args, {
    ...OUTPUT_OPTIONS,
    ...PASS_OPTIONS,
    ...COVER_OPTIONS,
    ...SNS_OPTIONS,
    ...OVERRIDE_OPTIONS,
    ...KIND_OPTIONS,
    ...CONTENT_OPTIONS,
    mode: text,
  })
  if (parsed === null) return { command: 'help' }
  const { values, positionals } = parsed
  const image = requireImage(positionals)
  const content = contentArgs(values, positionals)
  if (content.files.length === 0 && content.text === undefined) {
    throw new UsageError('埋め込むファイルを 1 つ以上指定するか、--text で文章を指定してください')
  }
  const mode = value(values, 'mode')
  if (mode !== undefined && mode !== 'file' && mode !== 'sns') {
    throw new UsageError('--mode は file か sns を指定してください')
  }
  return {
    command: 'embed',
    image,
    ...content,
    output: requireOutput(values),
    mode,
    given: Object.keys(values),
    ...passArgs(values),
    ...coverArgs(values),
    ...snsArgs(values),
    ...kindArgs(values),
  }
}

function parseExtract(args: string[]): CliArgs {
  const parsed = parse(args, { ...PASS_OPTIONS, dir: { type: 'string', short: 'd' } })
  if (parsed === null) return { command: 'help' }
  const { values, positionals } = parsed
  return { command: 'extract', image: onlyImage(positionals), dir: value(values, 'dir') ?? '.', ...passArgs(values) }
}

function parseCapacity(args: string[]): CliArgs {
  const parsed = parse(args, {
    ...COVER_OPTIONS,
    ...SNS_OPTIONS,
    ...OVERRIDE_OPTIONS,
    ...KIND_OPTIONS,
    ...CONTENT_OPTIONS,
  })
  if (parsed === null) return { command: 'help' }
  const { values, positionals } = parsed
  return {
    command: 'capacity',
    image: requireImage(positionals),
    ...contentArgs(values, positionals),
    ...coverArgs(values),
    ...snsArgs(values),
    ...kindArgs(values),
  }
}

function parseProbe([action, ...args]: string[]): CliArgs {
  if (action === '--help') return { command: 'help' }
  if (action === 'make') {
    const parsed = parse(args, { ...OUTPUT_OPTIONS, ...SNS_OPTIONS })
    if (parsed === null) return { command: 'help' }
    const { values, positionals } = parsed
    return {
      command: 'probe-make',
      image: onlyImage(positionals),
      output: requireOutput(values),
      ...snsArgs(values),
    }
  }
  if (action === 'read') {
    const parsed = parse(args, {})
    if (parsed === null) return { command: 'help' }
    return { command: 'probe-read', image: onlyImage(parsed.positionals) }
  }
  throw new UsageError('probe の後に make か read を指定してください')
}

export function parseCli(argv: string[]): CliArgs {
  if (argv.length === 0) throw new UsageError('コマンドを指定してください(--help で使い方を表示します)')
  const [name, ...rest] = argv
  if (name === '--help' || name === '-h') return { command: 'help' }
  if (name === '--version') return { command: 'version' }
  if (name === 'embed') return parseEmbed(rest)
  if (name === 'extract') return parseExtract(rest)
  if (name === 'capacity') return parseCapacity(rest)
  if (name === 'probe') return parseProbe(rest)
  if (name.startsWith('-')) throw new UsageError(`未知のオプションです: ${name}`)
  throw new UsageError(`未知のコマンドです: ${name}`)
}
