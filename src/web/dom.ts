import { MAX_INPUT_BYTES } from '../core/cover.ts'
import { isSafeToPreview } from '../core/image-info.ts'
import { CancelledError, RequestError } from './client.ts'

export function byId<T extends HTMLElement = HTMLElement>(id: string): T {
  const element = document.getElementById(id)
  if (element === null) throw new Error(`#${id} がない`)
  return element as T
}

/** 属性と中身を指定して要素を作る。文字列は必ずテキストとして入れる */
export function make<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  properties: Partial<HTMLElementTagNameMap[K]> = {},
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const element = Object.assign(document.createElement(tag), properties)
  element.append(...children)
  return element
}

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

export function showMessage(element: HTMLElement, text: string, isError = false): void {
  element.classList.toggle('error', isError)
  element.textContent = text
}

/** ファイルの選択とドラッグ&ドロップを、どちらも同じ関数で受ける */
export function onFiles(input: HTMLInputElement, receive: (files: File[]) => void): void {
  const target = input.closest<HTMLElement>('[data-drop]')!
  input.addEventListener('change', () => {
    if (input.files !== null && input.files.length > 0) receive([...input.files])
    // 同じファイルをもう一度選んでも change が起きるようにする
    input.value = ''
  })
  target.addEventListener('dragover', (event) => {
    event.preventDefault()
    target.classList.add('over')
  })
  target.addEventListener('dragleave', () => target.classList.remove('over'))
  target.addEventListener('drop', (event) => {
    event.preventDefault()
    target.classList.remove('over')
    const files = [...(event.dataTransfer?.files ?? [])]
    if (files.length > 0) receive(files)
  })
}

/** 寸法を調べるために読む、先頭の長さ。大きな EXIF や ICC の後に寸法があることも多い */
const HEAD_BYTES = 4 * 1024 ** 2

/**
 * 画像を表示する。大きすぎるもの、寸法のわからないものは、ブラウザに復号させない。
 * 待っている間に別の画像が選ばれたら、何もせず false を返す。
 */
export async function preview(image: HTMLImageElement, file: File, isCurrent: () => boolean): Promise<boolean> {
  const empty = image.parentElement!.querySelector<HTMLElement>('.empty')!
  if (image.src !== '') URL.revokeObjectURL(image.src)
  image.removeAttribute('src')
  image.hidden = true
  empty.hidden = false

  const safe =
    file.size <= MAX_INPUT_BYTES &&
    (await file.slice(0, HEAD_BYTES).arrayBuffer().then((head) => isSafeToPreview(new Uint8Array(head)), () => false))
  if (!isCurrent()) return false
  if (!safe) return true
  const url = URL.createObjectURL(file)
  image.src = url
  const decoded = await image.decode().then(() => true, () => false)
  if (!isCurrent()) return false
  image.hidden = !decoded
  empty.hidden = decoded
  return true
}

/** ファイル名の行と、寸法(表示できていれば)とサイズの行 */
export function describePhoto(image: HTMLImageElement, file: File): HTMLElement[] {
  const size = image.hidden ? '' : `${image.naturalWidth}×${image.naturalHeight}、`
  return [make('span', {}, file.name), make('span', { className: 'size' }, `${size}${bytes(file.size)}`)]
}

/** パスフレーズの欄。公開モードは独立した選択肢で、空欄から切り替わることはない */
export function secretFields(prefix: 'embed' | 'extract'): { read(): string | null; onChange(listener: () => void): void } {
  const secret = byId(`${prefix}-secret`)
  const inputs = [...secret.querySelectorAll<HTMLInputElement>('input[type="password"]')]
  const show = byId<HTMLInputElement>(`${prefix}-show`)
  const locks = [...document.querySelectorAll<HTMLInputElement>(`input[name="${prefix}-lock"]`)]
  const isPublic = () => locks.find((lock) => lock.checked)?.value === 'public'

  show.addEventListener('change', () => {
    for (const input of inputs) input.type = show.checked ? 'text' : 'password'
  })
  for (const lock of locks) lock.addEventListener('change', () => (secret.hidden = isPublic()))

  return {
    read() {
      if (isPublic()) return null
      const [first, second] = inputs
      if (first.value === '') {
        first.focus()
        throw new RequestError('input', 'パスフレーズを入力してください')
      }
      if (second !== undefined && first.value !== second.value) {
        second.focus()
        throw new RequestError('input', '2 つのパスフレーズが違います')
      }
      return first.value
    },
    onChange(listener) {
      for (const element of [...inputs, ...locks]) element.addEventListener('input', listener)
    },
  }
}

/**
 * 依頼の内容を確かめてから実行し、結果かエラーを表示する。
 *
 * 画面の設定と結果が食い違わないよう、実行中は中止以外の操作を受け付けない。
 * `prepare` は設定を読み取るところまで、`run` はその後の処理を受け持つ。
 */
export async function runTask<T>(
  prefix: 'embed' | 'extract',
  progress: string,
  prepare: () => T,
  run: (request: T) => Promise<void>,
): Promise<void> {
  const cancel = byId<HTMLButtonElement>(`${prefix}-cancel`)
  const message = byId(`${prefix}-message`)
  const result = byId(`${prefix}-result`)
  result.hidden = true
  let request: T
  try {
    request = prepare()
  } catch (error) {
    showMessage(message, errorText(error), true)
    return
  }

  const controls = [
    ...byId(`panel-${prefix}`).querySelectorAll<HTMLButtonElement | HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>('button, input, select, textarea'),
  ].filter((control) => control !== cancel && !control.disabled)
  for (const control of controls) control.disabled = true
  cancel.hidden = false
  cancel.focus()
  showMessage(message, progress)
  try {
    await run(request)
    showMessage(message, '')
  } catch (error) {
    if (error instanceof CancelledError) showMessage(message, '中止しました')
    else showMessage(message, errorText(error), true)
  } finally {
    for (const control of controls) control.disabled = false
    cancel.hidden = true
    if (result.hidden) byId(`${prefix}-submit`).focus()
    else result.focus()
  }
}

/** iPhone と iPad。iPad は Mac と名乗るので、指で触れる画面かどうかで見分ける */
const isIos = () =>
  /iPhone|iPad|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1)

/**
 * 写真ライブラリに保存するボタン。iOS 以外では null。
 *
 * Web から写真ライブラリへは直接書き込めないので、共有メニューを開いて「画像を保存」を選んでもらう。
 * 保存されたかどうかは知らされず、保存しても完了の通知が来ない版もあるので、成功したとは表示しない。
 */
export function photosButton(file: File, className: string, onFailure: () => void): HTMLButtonElement | null {
  if (!isIos() || navigator.canShare?.({ files: [file] }) !== true) return null
  const button = make('button', { type: 'button', className }, '写真に保存')
  button.addEventListener('click', () => {
    // 題名や文章を添えると「画像を保存」が出なくなるので、ファイルだけを渡す
    navigator.share({ files: [file] }).catch((error: unknown) => {
      if (!(error instanceof DOMException && error.name === 'AbortError')) onFailure()
    })
  })
  return button
}

/** 1 つの結果欄に属する保存リンク */
export class SavedFiles {
  readonly #urls: string[] = []

  /** 結果欄と一緒に解放する URL を作る */
  url(data: Uint8Array, type: string): string {
    const url = URL.createObjectURL(new Blob([new Uint8Array(data)], { type }))
    this.#urls.push(url)
    return url
  }

  /** 中身を開かせないよう、種類は常に汎用のバイナリにする */
  link(name: string, data: Uint8Array, label: string, className = ''): HTMLAnchorElement {
    return make('a', { href: this.url(data, 'application/octet-stream'), download: name, className }, label)
  }

  /** 結果欄を空にし、前の結果の中身をメモリから解放する */
  clear(result: HTMLElement): void {
    result.hidden = true
    result.replaceChildren()
    for (const url of this.#urls.splice(0)) URL.revokeObjectURL(url)
  }
}
