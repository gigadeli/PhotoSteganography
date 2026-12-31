import { randomBytes } from 'node:crypto'
import { link, lstat, mkdir, open, readFile, rm, rmdir, stat } from 'node:fs/promises'
import path from 'node:path'
import { StegoError, type StegoFile } from '../core/stego.ts'
import { UsageError } from './args.ts'

const MAX_IMAGE_BYTES = 512 * 1024 ** 2
const MAX_INPUT_TOTAL_BYTES = 256 * 1024 ** 2
const LINK_FALLBACK_CODES = new Set(['EPERM', 'ENOTSUP', 'ENOSYS', 'EINVAL', 'EOPNOTSUPP'])
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

function fsCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' ? code : undefined
}

function fsReason(error: unknown): string {
  const code = fsCode(error)
  return code === undefined ? '' : ` (${code})`
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  const viewA = Buffer.from(a.buffer, a.byteOffset, a.byteLength)
  const viewB = Buffer.from(b.buffer, b.byteOffset, b.byteLength)
  return Buffer.compare(viewA, viewB) === 0
}

function startsWith(bytes: Uint8Array, prefix: readonly number[]): boolean {
  if (bytes.length < prefix.length) return false
  for (let i = 0; i < prefix.length; i++) if (bytes[i] !== prefix[i]) return false
  return true
}

export async function readImageFile(filePath: string): Promise<Uint8Array> {
  let info
  try {
    info = await stat(filePath)
  } catch (error) {
    throw new StegoError('input', `画像ファイルを読み込めません: ${filePath}${fsReason(error)}`)
  }
  if (!info.isFile()) {
    throw new StegoError('input', `画像ファイルが通常ファイルではありません: ${filePath}`)
  }
  if (info.size > MAX_IMAGE_BYTES) {
    throw new StegoError('limit', '画像ファイルが大きすぎます(上限 512 MiB)')
  }
  try {
    const bytes = await readFile(filePath)
    if (bytes.length > MAX_IMAGE_BYTES) {
      throw new StegoError('limit', '画像ファイルが大きすぎます(上限 512 MiB)')
    }
    return bytes
  } catch (error) {
    if (error instanceof StegoError) throw error
    throw new StegoError('input', `画像ファイルを読み込めません: ${filePath}${fsReason(error)}`)
  }
}

/** 埋め込むファイルを stat で確かめてから読む。名前は path.basename */
export async function readInputFiles(filePaths: string[]): Promise<StegoFile[]> {
  let total = 0
  for (const filePath of filePaths) {
    let info
    try {
      info = await stat(filePath)
    } catch (error) {
      throw new StegoError('input', `入力ファイルを読み込めません: ${filePath}${fsReason(error)}`)
    }
    if (!info.isFile()) {
      throw new StegoError('input', `通常ファイル以外は埋め込めません: ${filePath}`)
    }
    total += info.size
    if (total > MAX_INPUT_TOTAL_BYTES) {
      throw new StegoError('limit', '埋め込むファイルの合計サイズが上限 256 MiB を超えました')
    }
  }

  const files: StegoFile[] = []
  let readTotal = 0
  for (const filePath of filePaths) {
    let data: Buffer
    try {
      data = await readFile(filePath)
    } catch (error) {
      throw new StegoError('input', `入力ファイルを読み込めません: ${filePath}${fsReason(error)}`)
    }
    readTotal += data.length
    if (readTotal > MAX_INPUT_TOTAL_BYTES) {
      throw new StegoError('limit', '埋め込むファイルの合計サイズが上限 256 MiB を超えました')
    }
    files.push({ name: path.basename(filePath), data })
  }
  return files
}

export async function assertOutputAbsent(output: string): Promise<void> {
  try {
    await lstat(output)
  } catch (error) {
    const code = fsCode(error)
    if (code === 'ENOENT' || code === 'ENOTDIR') return
    throw new StegoError('input', `出力先を確認できません: ${output}${fsReason(error)}`)
  }
  throw new StegoError('input', `出力先が既に存在します: ${output}`)
}

/** 出力の拡張子が入力画像の形式と合うか確かめる */
export function checkOutputExtension(image: Uint8Array, output: string): void {
  let expected: string[] = []
  if (startsWith(image, PNG_SIGNATURE)) expected = ['.png']
  else if (image.length >= 3 && image[0] === 0xff && image[1] === 0xd8 && image[2] === 0xff) {
    expected = ['.jpg', '.jpeg']
  }
  if (expected.length === 0) return
  const extension = path.extname(output).toLowerCase()
  if (!expected.includes(extension)) {
    throw new UsageError(`出力ファイルの拡張子は ${expected.join(' または ')} にしてください: ${output}`)
  }
}

/** SNS モードの出力は、入力の形式によらず JPEG になる */
export function checkJpegExtension(output: string): void {
  if (!/\.jpe?g$/i.test(output)) {
    throw new UsageError(`SNS モードの出力は JPEG です。拡張子を .jpg にしてください: ${output}`)
  }
}

interface OutputEntry {
  dir: string
  name: string
  data: Uint8Array
}

/** ファイルの実体。同じパスが別のファイルに入れ替わっていないかを確かめる */
interface FileIdentity {
  dev: bigint
  ino: bigint
}

interface PendingOutput {
  finalPath: string
  tempPath: string
  identity: FileIdentity
  data: Uint8Array
  /** この実行で作った最終ファイル。まだなら null */
  created: FileIdentity | null
}

async function createTemp(dir: string, data: Uint8Array): Promise<{ tempPath: string; identity: FileIdentity }> {
  let lastError: unknown
  for (let attempt = 0; attempt < 10; attempt++) {
    const tempPath = path.join(dir, `.stego-${randomBytes(12).toString('hex')}.tmp`)
    let handle
    try {
      handle = await open(tempPath, 'wx')
    } catch (error) {
      if (fsCode(error) === 'EEXIST') {
        lastError = error
        continue
      }
      throw new StegoError('input', `一時ファイルを作成できません: ${dir}${fsReason(error)}`)
    }
    let identity: FileIdentity
    try {
      await handle.writeFile(data)
      await handle.sync()
      identity = await handle.stat({ bigint: true })
      await handle.close()
    } catch (error) {
      try {
        await handle.close()
      } catch {
        // 既に閉じている
      }
      await rm(tempPath, { force: true }).catch(() => {})
      throw new StegoError('input', `出力を書き込めません: ${dir}${fsReason(error)}`)
    }
    try {
      const written = await readFile(tempPath)
      if (!sameBytes(written, data)) {
        throw new StegoError('internal', '書き込んだ内容を読み直した結果が一致しませんでした')
      }
    } catch (error) {
      await rm(tempPath, { force: true }).catch(() => {})
      if (error instanceof StegoError) throw error
      throw new StegoError('input', `書き込んだ内容を確認できません: ${dir}${fsReason(error)}`)
    }
    return { tempPath, identity }
  }
  throw new StegoError('input', `一時ファイルを作成できません: ${dir}${fsReason(lastError)}`)
}

/** 一時ファイルを最終的な名前にする。既存のファイルは上書きしない。作れた時点で `created` に記録する */
async function commit(item: PendingOutput): Promise<void> {
  const { tempPath, finalPath, data, identity } = item
  const occupied = () => new StegoError('input', `出力先が既に存在します: ${finalPath}`)
  const failed = (error: unknown) => new StegoError('input', `出力先に書き込めません: ${finalPath}${fsReason(error)}`)
  try {
    await link(tempPath, finalPath)
    // ハードリンクなので、実体は一時ファイルと同じ
    item.created = identity
    return
  } catch (error) {
    const code = fsCode(error)
    if (code === 'EEXIST') throw occupied()
    if (code === undefined || !LINK_FALLBACK_CODES.has(code)) throw failed(error)
  }

  // ハードリンクを使えないファイルシステムでは、新規作成に限って開いて書く
  let handle
  try {
    handle = await open(finalPath, 'wx')
  } catch (error) {
    throw fsCode(error) === 'EEXIST' ? occupied() : failed(error)
  }
  try {
    item.created = await handle.stat({ bigint: true }).catch(() => handle.stat({ bigint: true }))
    await handle.writeFile(data)
    await handle.sync()
  } catch (error) {
    if (item.created !== null) throw failed(error)
    // 自分が作ったファイルだと確かめられないので、消さずに知らせる
    throw new StegoError('input', `${failed(error).message}。空のファイルが残っている可能性があります`)
  } finally {
    await handle.close().catch(() => {})
  }
}

/**
 * この実行で作ったファイルだけを消す。別のファイルに入れ替わっていれば触らない。
 * 確認と削除は別の操作なので、その間に入れ替わった場合までは防げない。
 * 消せずに残っているかもしれなければ false を返す。
 */
async function removeCreated(filePath: string, created: FileIdentity): Promise<boolean> {
  try {
    const current = await lstat(filePath, { bigint: true })
    if (current.dev === created.dev && current.ino === created.ino) await rm(filePath)
    return true
  } catch (error) {
    return fsCode(error) === 'ENOENT'
  }
}

/**
 * 全部の一時ファイルを書き終えてから確定する。
 * 既存ファイルは上書きせず、途中で失敗したら確定済みの分も含めて消す。
 */
async function writeOutputs(entries: OutputEntry[]): Promise<void> {
  const pending: PendingOutput[] = []
  let failure: unknown
  try {
    for (const { dir, name, data } of entries) {
      pending.push({ finalPath: path.join(dir, name), data, created: null, ...(await createTemp(dir, data)) })
    }
    for (const item of pending) await commit(item)
  } catch (error) {
    failure = error
  }

  const left: string[] = []
  for (const { finalPath, tempPath, identity, created } of pending) {
    if (failure !== undefined && created !== null && !(await removeCreated(finalPath, created))) left.push(finalPath)
    if (!(await removeCreated(tempPath, identity))) left.push(tempPath)
  }
  if (failure === undefined && left.length === 0) return
  const message = failure === undefined ? '出力は保存しましたが、後始末に失敗しました' : failure instanceof Error ? failure.message : String(failure)
  if (left.length > 0) throw new StegoError('input', `${message}。次のファイルを消せずに残っています: ${left.join(', ')}`)
  throw failure
}

export async function writeOutputFile(outputPath: string, data: Uint8Array): Promise<void> {
  await writeOutputs([{ dir: path.dirname(outputPath), name: path.basename(outputPath), data }])
}

/** 抽出したファイルを保存先へ書く。保存先が無ければ作り、失敗したら作ったフォルダーも消す */
export async function writeExtractedFiles(dir: string, files: StegoFile[], names: string[]): Promise<void> {
  const missingDirs: string[] = []
  let current = path.resolve(dir)
  for (;;) {
    try {
      await lstat(current)
      break
    } catch (error) {
      if (fsCode(error) !== 'ENOENT') {
        throw new StegoError('input', `保存先を確認できません: ${dir}${fsReason(error)}`)
      }
      missingDirs.push(current)
    }
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  const targetExists = missingDirs.length === 0

  if (targetExists) {
    let info
    try {
      info = await stat(dir)
    } catch (error) {
      throw new StegoError('input', `保存先を確認できません: ${dir}${fsReason(error)}`)
    }
    if (!info.isDirectory()) throw new StegoError('input', `保存先がフォルダーではありません: ${dir}`)
  } else {
    try {
      await mkdir(dir, { recursive: true })
    } catch (error) {
      throw new StegoError('input', `保存先を作成できません: ${dir}${fsReason(error)}`)
    }
  }

  try {
    const conflicts: string[] = []
    for (const name of names) {
      const target = path.join(dir, name)
      try {
        await lstat(target)
        conflicts.push(name)
      } catch (error) {
        if (fsCode(error) !== 'ENOENT') {
          throw new StegoError('input', `保存先を確認できません: ${target}${fsReason(error)}`)
        }
      }
    }
    if (conflicts.length > 0) {
      throw new StegoError('input', `保存先に同名のファイルが既に存在します: ${conflicts.join(', ')}`)
    }
    const entries = names.map((name, index) => ({ dir, name, data: files[index].data }))
    await writeOutputs(entries)
  } catch (error) {
    if (!targetExists) {
      // 作ったフォルダーを、空の場合だけ内側から順に消す
      for (const created of missingDirs) await rmdir(created).catch(() => {})
    }
    throw error
  }
}
