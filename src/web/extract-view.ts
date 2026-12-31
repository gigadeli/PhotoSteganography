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
    byId('extract-caption').replaceChildren(...describePhoto(image, file))
    if (await preview(image, file, () => photo === file)) byId('extract-caption').replaceChildren(...describePhoto(image, file))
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
      async (request) => {
        try {
          showFiles(result, saved, await client.request('extract', request))
        } catch (error) {
          if (!(error instanceof RequestError) || error.code !== 'no-data') throw error
          throw new RequestError('no-data', `${error.message}。SNS の写真なら、元の大きさで保存し直してみてください`)
        }
      },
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
    make('h2', {}, '取り出しました'),
    make('ul', { className: 'files' }, ...rows),
  )
  const notes = ['心当たりのないファイルは開かないでください']
  if (files.some((file, i) => file.name !== names[i])) {
    notes.push('使えない文字や重複のある名前は、付け直しました')
  }
  result.append(make('ul', { className: 'notes' }, ...notes.map((note) => make('li', {}, note))))
  result.hidden = false
}
