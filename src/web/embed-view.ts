import type { ImageKind } from '../core/stego.ts'
import { CancelledError, Client, RequestError } from './client.ts'
import {
  byId,
  bytes,
  describePhoto,
  errorText,
  forScreen,
  make,
  onFiles,
  preview,
  runTask,
  SavedFiles,
  secretFields,
  showMessage,
} from './dom.ts'
import type { CapacityReport, EmbedReport, ImageSettings, Mode, Requests } from './protocol.ts'

const KIND_NAMES: Record<ImageKind, string> = {
  photo: '写真',
  illustration: 'べた塗りの多いイラスト',
  'line-art': '白黒の線画や文字',
}

const FILE_NOTES = [
  '出力は「ファイル」として送ってください。コピー&ペースト、編集後の保存、画像の自動最適化で失われます',
  '元の写真を公開したり使い回したりしないでください。比べると変更した場所がわかります',
]
const PNG_NOTE = 'JPEG から変換した PNG は勧めません。JPEG の痕跡との食い違いが手がかりになりえます'
const SNS_NOTES = [
  '投稿した後に、自分で画像を保存し直して取り出せるか確かめてください。下の試験は、実際のサイトでの成功を保証しません',
  '投稿時に切り抜かないでください。取り出すときは原寸に近い画像を保存してください',
  '元の写真を公開したり使い回したりしないでください。比べると変更した場所がわかります',
]

export function setUpEmbed(): void {
  const client = new Client()
  const caption = byId('embed-caption')
  const image = byId<HTMLImageElement>('embed-preview')
  const output = byId<HTMLImageElement>('embed-output')
  const views = byId('embed-views')
  const usage = byId('embed-usage')
  const list = byId('embed-list')
  const result = byId('embed-result')
  const secret = secretFields('embed')
  const saved = new SavedFiles()
  const checked = (id: string) => byId<HTMLInputElement>(id).checked
  let photo: File | null = null
  /** 元の写真の表示が終わるのを待つためのもの */
  let previewed: Promise<boolean> = Promise.resolve(false)
  let description = ''
  let files: File[] = []
  let busy = false
  /** いま表示している容量。写真の表示が終わったときに描き直す */
  let latest: CapacityReport | null = null
  let latestProblem = ''

  const mode = () =>
    (document.querySelector<HTMLInputElement>('input[name="mode"]:checked')?.value as Mode | undefined) ?? null

  /** 写真の欄に、元の写真と埋め込み後のどちらを表示するか */
  function show(view: 'before' | 'after'): void {
    output.parentElement!.classList.toggle('after', view === 'after')
    views.querySelector<HTMLInputElement>(`input[value="${view}"]`)!.checked = true
  }

  /** 前の結果を消し、元の写真の表示に戻す */
  function clearResult(): void {
    saved.clear(result)
    output.hidden = true
    output.removeAttribute('src')
    views.hidden = true
    show('before')
  }

  /** 実際に保存される画像を表示し、元の写真と見比べられるようにする。元の写真を表示できなければ何もしない */
  async function showOutput(data: Uint8Array): Promise<void> {
    const url = saved.url(data, data[0] === 0x89 ? 'image/png' : 'image/jpeg')
    output.src = url
    const [decoded] = await Promise.all([output.decode().then(() => true, () => false), previewed])
    // 待っている間に前の結果が消されていれば、src も変わっている
    if (!decoded || image.hidden || output.getAttribute('src') !== url) return
    output.hidden = false
    views.hidden = false
    show('after')
  }

  /** 選んだ渡し方に関係する設定だけを読む */
  function settings(chosen: Mode): ImageSettings {
    const kind = (byId<HTMLSelectElement>('kind').value as ImageKind | '') || undefined
    if (chosen === 'file') {
      return {
        kind,
        stripExtras: checked('strip-extras'),
        stripMetadata: checked('strip-metadata'),
        discardProvenance: checked('discard-provenance'),
      }
    }
    const edge = byId<HTMLInputElement>('max-edge')
    if (!edge.validity.valid) throw new RequestError('input', '長辺の縮小は、512 から 20000 までの整数で指定してください')
    const color = parseInt(byId<HTMLInputElement>('background').value.slice(1), 16)
    const profile = byId<HTMLSelectElement>('profile').value as 'standard' | 'low-resolution' | ''
    const contrast = byId<HTMLSelectElement>('headroom').value
    return {
      kind,
      profile: profile || undefined,
      maxEdge: edge.value === '' ? undefined : edge.valueAsNumber,
      headroom: contrast === '' ? undefined : contrast === 'lower',
      background: checked('use-background') ? [color >> 16, (color >> 8) & 255, color & 255] : undefined,
    }
  }

  function describe(report: CapacityReport | null, problem = ''): void {
    latest = report
    latestProblem = problem
    const lines = [description]
    let over = problem !== ''
    if (problem !== '') lines.push(problem)
    if (report !== null) {
      const { capacity, recommended, stored, kind } = report
      if (kind !== null) lines.push(`${KIND_NAMES[kind]}として処理します`)
      if (stored === null) {
        lines.push(`最大 ${bytes(capacity)} まで入ります`)
        if (recommended < capacity) lines.push(`目立ちにくい目安は ${bytes(recommended)}`)
      } else if (stored > capacity) {
        over = true
        lines.push(`入りきりません。圧縮後 ${bytes(stored)} に対して、入るのは ${bytes(capacity)} までです`)
      } else {
        lines.push(`圧縮後 ${bytes(stored)}。最大 ${bytes(capacity)} の ${Math.max(1, Math.round((stored / capacity) * 100))}% を使います`)
        if (stored > recommended) lines.push('多めです。画質の変化とサイズの増加が目立ちやすくなります')
      }
    }
    caption.classList.toggle('over', over)
    caption.replaceChildren(...lines.filter((line) => line !== '').map((line) => make('span', {}, line, make('br'))))
    const share = report === null || report.stored === null ? 0 : report.stored / Math.max(1, report.capacity)
    usage.hidden = share === 0
    usage.classList.toggle('over', share > 1)
    usage.querySelector('div')!.style.width = `${Math.min(100, Math.max(1, share * 100))}%`
  }

  /** 写真、渡し方、ファイル、設定のどれかが変わるたびに、入る量を調べ直す */
  async function refresh(): Promise<void> {
    if (busy) return
    client.cancel()
    clearResult()
    const chosen = mode()
    for (const group of document.querySelectorAll<HTMLElement>('#embed-details [data-for]')) {
      group.hidden = group.dataset.for !== 'any' && group.dataset.for !== (chosen ?? 'file')
    }
    if (photo === null) return
    describe(null)
    if (chosen === null) return
    try {
      describe(await client.request('capacity', { image: photo, files, mode: chosen, settings: settings(chosen) }))
    } catch (error) {
      if (!(error instanceof CancelledError)) describe(null, errorText(error))
    }
  }

  function listFiles(): void {
    list.replaceChildren(
      ...files.map((file, index) => {
        const remove = make('button', { type: 'button', ariaLabel: `${file.name} を外す` }, '外す')
        remove.addEventListener('click', () => {
          files.splice(index, 1)
          listFiles()
          byId('embed-files').focus()
          void refresh()
        })
        return make(
          'li',
          {},
          make('span', { className: 'title' }, file.name),
          make('span', { className: 'size' }, bytes(file.size)),
          remove,
        )
      }),
    )
  }

  onFiles(byId<HTMLInputElement>('embed-image'), async ([file]) => {
    if (busy) return
    photo = file
    image.hidden = true
    description = describePhoto(image, file)
    showMessage(byId('embed-message'), '')
    void refresh()
    previewed = preview(image, file, () => photo === file)
    if (!(await previewed)) return
    description = describePhoto(image, file)
    describe(latest, latestProblem)
  })
  onFiles(byId<HTMLInputElement>('embed-files'), (added) => {
    if (busy) return
    files.push(...added)
    listFiles()
    void refresh()
  })
  for (const element of document.querySelectorAll('input[name="mode"], #embed-details input, #embed-details select')) {
    element.addEventListener('change', () => void refresh())
  }
  secret.onChange(clearResult)
  views.addEventListener('change', (event) => show((event.target as HTMLInputElement).value as 'before' | 'after'))
  byId('embed-cancel').addEventListener('click', () => client.cancel())
  byId('panel-embed').addEventListener('submit', (event) => {
    event.preventDefault()
    if (busy) return
    busy = true
    client.cancel()
    clearResult()
    void runTask(
      'embed',
      '埋め込んで、取り出せることを確かめています。大きな写真では数十秒かかります',
      () => {
        const chosen = mode()
        if (photo === null) throw new RequestError('input', '写真を選んでください')
        if (chosen === null) throw new RequestError('input', '渡し方を選んでください')
        if (files.length === 0) throw new RequestError('input', '入れるファイルを追加してください')
        return { image: photo, files, mode: chosen, settings: settings(chosen), passphrase: secret.read() }
      },
      async (request) => {
        const report = await client.request('embed', request)
        describe({ ...report, recommended: Infinity })
        showResult(result, saved, request, report)
        // 表示を待つ間に中止できるように見えないよう、処理はここで終える
        void showOutput(report.image)
      },
    ).finally(() => {
      busy = false
      // 中止や失敗の後は、容量の表示を現在の設定に合わせ直す
      if (result.hidden) void refresh()
    })
  })
}

/** 形式に合う拡張子を付け、元の写真と取り違えない名前にする */
function outputName(original: string, isPng: boolean): string {
  return `${original.replace(/\.[^.]*$/, '')}-out.${isPng ? 'png' : 'jpg'}`
}

function showResult(result: HTMLElement, saved: SavedFiles, request: Requests['embed'], report: EmbedReport): void {
  saved.clear(result)
  const isPng = report.image[0] === 0x89
  const notes = [
    ...(request.passphrase === null ? ['パスフレーズなしなので、誰でも取り出せます'] : []),
    ...(request.mode === 'sns' ? SNS_NOTES : FILE_NOTES),
    ...(isPng ? [PNG_NOTE] : []),
    ...report.notices.map(forScreen),
  ]
  const name = outputName(request.image.name, isPng)
  result.replaceChildren(
    make('h2', {}, '埋め込みました'),
    make('p', {}, `${name}(${bytes(report.image.length)})。取り出せることを確認済みです`),
    saved.link(name, report.image, '写真を保存', 'primary'),
    make('ul', { className: 'notes' }, ...notes.map((note) => make('li', {}, note))),
  )
  if (report.simulation.length > 0) {
    const rows = report.simulation.map(({ name: transform, recovered }) =>
      make(
        'tr',
        {},
        make('th', { scope: 'row' }, transform),
        make(
          'td',
          { className: recovered === false ? 'lost' : '' },
          recovered === null ? 'このブラウザでは試せません' : recovered ? '取り出せた' : '取り出せない',
        ),
      ),
    )
    result.append(
      make('div', {}, make('h3', {}, '縮小と再圧縮の試験'), make('table', { className: 'trials' }, make('tbody', {}, ...rows))),
    )
  }
  result.hidden = false
}
