import { ROUTINE_NOTICES } from '../../core/cover.ts'
import type { ImageKind } from '../../core/stego.ts'
import { RequestError } from '../client.ts'
import type { CapacityReport, Mode } from '../protocol.ts'

export function bytes(value: number): string {
  if (value < 1024) return `${value.toLocaleString('ja-JP')} バイト`
  const kib = value / 1024
  if (kib < 1024) return `${kib.toLocaleString('ja-JP', { maximumFractionDigits: 1 })} KB`
  return `${(kib / 1024).toLocaleString('ja-JP', { maximumFractionDigits: 1 })} MB`
}

/** コアのメッセージは CLI のオプション名で案内するので、画面の設定名に直す */
const OPTION_LABELS: Record<string, string> = {
  '--strip-extras': '付属の動画や HDR 情報を捨てる',
  '--strip-metadata': '撮影場所などの情報を消す',
  '--discard-provenance': '来歴情報(C2PA)を捨てる',
  '--background': '透明な部分を塗る',
  '--robust': '小さく縮小されても読めるようにする',
  '--max-edge': '長辺の上限',
}

export function forScreen(message: string): string {
  // 日本語の中では、置き換えた後に前後の空白が要らない
  return message.replace(/ ?--[a-z-]+ ?/g, (option) => `詳細設定の「${OPTION_LABELS[option.trim()] ?? option.trim()}」`)
}

export function errorText(error: unknown): string {
  if (error instanceof RequestError) {
    return error.code === 'unknown' ? `処理が止まりました: ${error.message}` : forScreen(error.message)
  }
  return `処理が止まりました: ${error instanceof Error ? error.message : String(error)}`
}

export const KIND_NAMES: Record<ImageKind, string> = {
  photo: '写真',
  illustration: 'イラスト',
  'line-art': '白黒の線画',
}

const ORIGINAL_NOTE = '元の写真は公開しないでください。比べると気づかれます'
/** 最初の 1 つは、次にすること */
const NOTES: Record<Mode, [string, ...string[]]> = {
  file: ['「ファイル」として送ってください。画像として貼り付けると、中身が消えます', ORIGINAL_NOTE],
  sns: ['投稿したら写真を保存し直し、取り出せるか確かめてください', '切り抜くと取り出せません', ORIGINAL_NOTE],
}

/** 埋め込んだ後の注意。次にすることと、この写真に固有のものは必ず見せ、決まった説明はたたむ */
export function resultNotes(mode: Mode, notices: string[]): { shown: string[]; folded: string[] } {
  const routine = Object.values(ROUTINE_NOTICES)
  const [next, ...always] = NOTES[mode]
  return {
    shown: [next, ...notices.filter((notice) => !routine.includes(notice)).map(forScreen)],
    folded: [...always, ...notices.filter((notice) => routine.includes(notice))],
  }
}

const HEAVY_NOTE = '量が多いので、画質が少し変わります'

/** 入る量の説明。`tooMuch` なら入りきらない */
export interface Amount {
  lines: string[]
  tooMuch: boolean
}

type Limits = Pick<CapacityReport, 'capacity' | 'recommended'>

export function describeFiles(stored: number | null, { capacity, recommended }: Limits): Amount {
  if (stored === null) {
    const lines = [`${bytes(capacity)}まで入ります`]
    if (recommended < capacity) lines.push(`きれいに仕上げるなら ${bytes(recommended)}まで`)
    return { lines, tooMuch: false }
  }
  if (stored > capacity) {
    return { lines: [`入りきりません。${bytes(capacity)}までのところ、${bytes(stored)}あります`], tooMuch: true }
  }
  return { lines: [`${bytes(stored)} / ${bytes(capacity)}`, ...(stored > recommended ? [HEAVY_NOTE] : [])], tooMuch: false }
}

/** 文章の場合は、バイト数の代わりに、あと何文字書けるかで示す */
export function describeText(length: number, stored: number | null, { capacity, recommended }: Limits): Amount {
  /** 目安なので、大きな数は 2 桁に丸める */
  const about = (value: number) => `約 ${Number(value < 100 ? value : value.toPrecision(2)).toLocaleString('ja-JP')} 文字`
  if (stored === null) {
    // 日本語は、圧縮すると 1 文字およそ 1 バイトになる
    const fits = (limit: number) => about(limit)
    const lines = [`日本語で${fits(capacity)}まで入ります`]
    if (recommended < capacity) lines.push(`きれいに仕上げるなら${fits(recommended)}まで`)
    return { lines, tooMuch: false }
  }
  // 短い文章ほどよく縮むので、そのままの割合では先の見込みが多すぎる。1 文字 1 バイトの文章が続くとみなして、ならす
  const perCharacter = (stored + 100) / (length + 100)
  if (stored > capacity) return { lines: [`${about(Math.ceil((stored - capacity) / perCharacter))}多すぎます`], tooMuch: true }
  const lines = [`あと${about(Math.floor((capacity - stored) / perCharacter))}`]
  if (stored > recommended) lines.push(HEAVY_NOTE)
  return { lines, tooMuch: false }
}
