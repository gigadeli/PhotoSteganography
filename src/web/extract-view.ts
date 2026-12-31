import type { StegoFile } from '../core/container.ts'
import { safeFileNames } from '../core/filename.ts'
import { Client, RequestError } from './client.ts'
import { byId, bytes, describePhoto, make, onFiles, preview, runTask, SavedFiles, secretFields, showMessage } from './dom.ts'

export function setUpExtract(): void {
  const client = new Client()
  const result = byId('extract-result')
  const secret = secretFields('extract')
  const saved = new SavedFiles()
  const image = byId<HTMLImageElement>('extract-preview')
  let photo: File | null = null
  let busy = false

  onFiles(byId<HTMLInputElement>('extract-image'), async ([file]) => {
    if (busy) return
    photo = file
    saved.clear(result)
    showMessage(byId('extract-message'), '')
    image.hidden = true
    byId('extract-caption').textContent = describePhoto(image, file)
    if (await preview(image, file, () => photo === file)) byId('extract-caption').textContent = describePhoto(image, file)
  })
  secret.onChange(() => saved.clear(result))

  byId('extract-cancel').addEventListener('click', () => client.cancel())
  byId('panel-extract').addEventListener('submit', (event) => {
    event.preventDefault()
    if (busy) return
    busy = true
    void runTask(
      'extract',
      '取り出しています',
      () => {
        if (photo === null) throw new RequestError('input', '写真を選んでください')
        return { image: photo, passphrase: secret.read() }
      },
      async (request) => showFiles(result, saved, await client.request('extract', request)),
    ).finally(() => {
      busy = false
    })
  })
}

function showFiles(result: HTMLElement, saved: SavedFiles, files: StegoFile[]): void {
  saved.clear(result)
  const names = safeFileNames(files.map((file) => file.name))
  const links = files.map(({ data }, i) => {
    const link = saved.link(names[i], data, '保存')
    link.ariaLabel = `${names[i]} を保存`
    return link
  })
  const rows = files.map(({ data }, i) =>
    make('li', {}, make('span', { className: 'title' }, names[i]), make('span', { className: 'size' }, bytes(data.length)), links[i]),
  )
  result.replaceChildren(
    make('h2', {}, `${files.length} 個のファイルを取り出しました`),
    make('ul', { className: 'files' }, ...rows),
  )
  const notes = ['他人から受け取ったファイルは、取り出せても安全とは限りません。心当たりのないものは開かないでください']
  if (files.some((file, i) => file.name !== names[i])) {
    notes.push('この端末で使えない文字を含む名前や、重複した名前は変更しました')
  }
  result.append(make('ul', { className: 'notes' }, ...notes.map((note) => make('li', {}, note))))
  result.hidden = false
}
