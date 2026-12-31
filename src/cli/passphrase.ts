import { readFile, stat } from 'node:fs/promises'
import { StringDecoder } from 'node:string_decoder'
import { StegoError, type Passphrase } from '../core/stego.ts'
import { UsageError, type PassArgs } from './args.ts'

const MAX_PASS_FILE_BYTES = 4096
const passDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

/** Ctrl+C による中断(終了コード 130) */
export class InterruptError extends Error {}

function fsCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' ? code : undefined
}

function fsReason(error: unknown): string {
  const code = fsCode(error)
  return code === undefined ? '' : ` (${code})`
}

/** --pass-file を読む。4 KiB まで、厳密な UTF-8、先頭 BOM 不可、末尾の改行を 1 つだけ除く */
export async function readPassFile(filePath: string): Promise<string> {
  let info
  try {
    info = await stat(filePath)
  } catch (error) {
    throw new StegoError('input', `パスフレーズファイルを読み込めません: ${filePath}${fsReason(error)}`)
  }
  if (!info.isFile()) {
    throw new StegoError('input', `パスフレーズファイルが通常ファイルではありません: ${filePath}`)
  }
  if (info.size > MAX_PASS_FILE_BYTES) {
    throw new StegoError('input', `パスフレーズファイルが大きすぎます(上限 4 KiB): ${filePath}`)
  }
  let bytes: Buffer
  try {
    bytes = await readFile(filePath)
  } catch (error) {
    throw new StegoError('input', `パスフレーズファイルを読み込めません: ${filePath}${fsReason(error)}`)
  }
  if (bytes.length > MAX_PASS_FILE_BYTES) {
    throw new StegoError('input', `パスフレーズファイルが大きすぎます(上限 4 KiB): ${filePath}`)
  }

  let text: string
  try {
    text = passDecoder.decode(bytes)
  } catch {
    throw new StegoError('input', `パスフレーズファイルが正しい UTF-8 ではありません: ${filePath}`)
  }
  if (text.startsWith('\uFEFF')) {
    throw new StegoError(
      'input',
      `パスフレーズファイルの先頭に BOM があります。BOM なしの UTF-8 で保存し直してください: ${filePath}`,
    )
  }
  if (text.endsWith('\r\n')) text = text.slice(0, -2)
  else if (text.endsWith('\n')) text = text.slice(0, -1)
  if (text.length === 0) throw new StegoError('input', 'パスフレーズが空です')
  return text
}

function dropLastCodePoint(text: string): string {
  if (text.length === 0) return text
  const last = text.charCodeAt(text.length - 1)
  if (last >= 0xdc00 && last <= 0xdfff && text.length >= 2) {
    const previous = text.charCodeAt(text.length - 2)
    if (previous >= 0xd800 && previous <= 0xdbff) return text.slice(0, -2)
  }
  return text.slice(0, -1)
}

/** 端末で文字も * も表示せずに 1 行読む。raw mode は必ず終了時に戻す */
function readHidden(prompt: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let text = ''
    const decoder = new StringDecoder('utf8')
    let settled = false

    const cleanup = () => {
      process.stdin.off('data', onData)
      process.stdin.off('end', onEnd)
      try {
        process.stdin.setRawMode?.(false)
      } catch {
        // 端末が既に閉じられている場合は戻せない
      }
      process.stdin.pause()
    }

    const finish = (error?: Error) => {
      if (settled) return
      settled = true
      cleanup()
      process.stderr.write('\n')
      if (error === undefined) resolve(text)
      else reject(error)
    }

    const onData = (chunk: Buffer) => {
      try {
        // 矢印キーなどの制御列を、パスフレーズの一部として取り込まない
        const decoded = decoder.write(chunk).replace(/\u001b(\[[0-9;?]*[ -/]*[@-~]|O.|.)?/g, '')
        for (const ch of decoded) {
          if (ch === '\r' || ch === '\n') {
            finish()
            return
          }
          if (ch === '\u0003') {
            finish(new InterruptError('中断しました'))
            return
          }
          if (ch === '\u007f' || ch === '\b') {
            text = dropLastCodePoint(text)
            continue
          }
          const code = ch.codePointAt(0) ?? 0
          if (code < 0x20) continue
          text += ch
        }
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)))
      }
    }

    const onEnd = () => {
      finish(new StegoError('input', 'パスフレーズを読み取れませんでした'))
    }

    process.stderr.write(prompt)
    try {
      process.stdin.setRawMode?.(true)
      process.stdin.resume()
      process.stdin.on('data', onData)
      process.stdin.on('end', onEnd)
    } catch (error) {
      finish(error instanceof Error ? error : new Error(String(error)))
    }
  })
}

export async function resolvePassphrase(
  command: 'embed' | 'extract',
  options: PassArgs,
): Promise<Passphrase> {
  if (options.noPassphrase) {
    if (command === 'embed') {
      process.stderr.write('パスフレーズなし(公開モード)です。誰でも取り出せるため、内容は保護されません\n')
    }
    return null
  }
  if (options.passFile !== undefined) return readPassFile(options.passFile)
  if (process.stdin.isTTY !== true || typeof process.stdin.setRawMode !== 'function') {
    throw new UsageError('パスフレーズを対話入力できません。--pass-file か --no-passphrase を指定してください')
  }
  const first = await readHidden('パスフレーズ: ')
  if (first.length === 0) throw new StegoError('input', 'パスフレーズが空です')
  if (command === 'extract') return first
  const second = await readHidden('パスフレーズ(確認): ')
  if (first !== second) throw new StegoError('input', 'パスフレーズが一致しません')
  return first
}
