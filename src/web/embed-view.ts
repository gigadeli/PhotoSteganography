import { packContainer } from '../core/container.ts'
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
  photosButton,
  preview,
  runTask,
  SavedFiles,
  secretFields,
  showMessage,
} from './dom.ts'
import type { CapacityReport, EmbedReport, ImageSettings, Mode, Requests } from './protocol.ts'

const KIND_NAMES: Record<ImageKind, string> = {
  photo: '写真',
  illustration: 'イラスト',
  'line-art': '白黒の線画',
}

const HEAVY_NOTE = '量が多く、よく見ると画質の変化がわかるかもしれません'
const ORIGINAL_NOTE = '元の写真は公開しないでください。比べると気づかれます'
const FILE_NOTES = ['「ファイル」として送ってください。画像として貼り付けると、中身が消えます', ORIGINAL_NOTE]
const SNS_NOTES = [
  '投稿したら写真を保存し直し、取り出せるか確かめてください',
  '切り抜くと取り出せません',
  ORIGINAL_NOTE,
]

export function setUpEmbed(): void {
  const client = new Client()
  const caption = byId('embed-caption')
  const image = byId<HTMLImageElement>('embed-preview')
  const output = byId<HTMLImageElement>('embed-output')
  const views = byId('embed-views')
  const usage = byId('embed-usage')
  const amount = byId('embed-capacity')
  const edgeError = byId('edge-error')
  const automatic = byId<HTMLSelectElement>('kind').options[0]
  const text = byId<HTMLTextAreaElement>('embed-text')
  const enclosure = byId('embed-enclosure')
  const list = byId('embed-list')
  const result = byId('embed-result')
  const secret = secretFields('embed')
  const saved = new SavedFiles()
  const checked = (id: string) => byId<HTMLInputElement>(id).checked
  let photo: File | null = null
  /** 元の写真の表示が終わるのを待つためのもの */
  let previewed: Promise<boolean> = Promise.resolve(false)
  let description: HTMLElement[] = []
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
    if (chosen === 'file') {
      return {
        kind: (byId<HTMLSelectElement>('kind').value as ImageKind | '') || undefined,
        stripExtras: checked('strip-extras'),
        stripMetadata: checked('strip-metadata'),
        discardProvenance: checked('discard-provenance'),
      }
    }
    const edge = byId<HTMLInputElement>('max-edge')
    if (!edge.validity.valid) throw new RequestError('input', '512 から 20000 までの整数にしてください')
    const color = parseInt(byId<HTMLInputElement>('background').value.slice(1), 16)
    return {
      robust: checked('robust'),
      maxEdge: edge.value === '' ? undefined : edge.valueAsNumber,
      background: checked('use-background') ? [color >> 16, (color >> 8) & 255, color & 255] : undefined,
    }
  }

  const isText = () => document.querySelector<HTMLInputElement>('input[name="content"]:checked')!.value === 'text'

  function describe(report: CapacityReport | null, problem = ''): void {
    latest = report
    latestProblem = problem
    caption.replaceChildren(...description, ...(problem === '' ? [] : [make('span', { className: 'problem' }, problem)]))
    automatic.textContent = report?.kind ? `自動(${KIND_NAMES[report.kind]})` : '自動'

    const { capacity = 0, recommended = 0 } = report ?? {}
    // 文章は書くたびに変わるので、Worker に頼まずにここで数える
    const stored = report === null ? null : !isText() ? report.stored : text.value === '' ? null : packContainer(text.value.toWellFormed()).stored.length
    const lines: HTMLElement[] = []
    if (report !== null && isText()) {
      lines.push(...describeText(text.value.length, stored, report))
    } else if (report !== null && stored === null) {
      lines.push(make('span', {}, `${bytes(capacity)}まで入ります`))
      if (recommended < capacity) lines.push(make('span', {}, `きれいに仕上げるなら ${bytes(recommended)}まで`))
    } else if (stored !== null && stored > capacity) {
      lines.push(make('span', { className: 'problem' }, `入りきりません。${bytes(capacity)}までのところ、${bytes(stored)}あります`))
    } else if (stored !== null) {
      lines.push(make('span', {}, `${bytes(stored)} / ${bytes(capacity)}`))
      if (stored > recommended) lines.push(make('span', {}, HEAVY_NOTE))
    }
    amount.replaceChildren(...lines)
    usage.hidden = stored === null
    usage.classList.toggle('over', stored !== null && stored > capacity)
    usage.querySelector('div')!.style.width = `${Math.min(100, Math.max(1, ((stored ?? 0) / Math.max(1, capacity)) * 100))}%`
  }

  /** 写真、渡し方、ファイル、設定のどれかが変わるたびに、入る量を調べ直す */
  async function refresh(): Promise<void> {
    if (busy) return
    client.cancel()
    clearResult()
    showMessage(edgeError, '')
    const chosen = mode()
    for (const group of document.querySelectorAll<HTMLElement>('#embed-details [data-for]')) {
      group.hidden = group.dataset.for !== (chosen ?? 'file')
    }
    if (photo === null) return
    describe(null)
    if (chosen === null) return
    try {
      describe(await client.request('capacity', { image: photo, files: isText() ? [] : files, mode: chosen, settings: settings(chosen) }))
    } catch (error) {
      if (error instanceof CancelledError) return
      // 設定の誤りは、直す欄のそばに出す
      if (error instanceof RequestError && error.code === 'input') showMessage(edgeError, error.message, true)
      else describe(null, errorText(error))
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
  text.addEventListener('input', () => {
    clearResult()
    describe(latest, latestProblem)
  })
  for (const element of document.querySelectorAll('input[name="content"]')) {
    element.addEventListener('change', () => {
      text.hidden = !isText()
      enclosure.hidden = isText()
      void refresh()
    })
  }
  secret.onChange(clearResult)
  views.addEventListener('change', (event) => show((event.target as HTMLInputElement).value as 'before' | 'after'))
  byId('embed-cancel').addEventListener('click', () => client.cancel())
  byId('panel-embed').addEventListener('submit', (event) => {
    event.preventDefault()
    if (busy) return
    busy = true
    let started = false
    clearResult()
    void runTask(
      'embed',
      '埋め込んでいます。大きな写真では数十秒かかります',
      () => {
        const chosen = mode()
        if (photo === null) throw new RequestError('input', '写真を選んでください')
        if (chosen === null) throw new RequestError('input', '渡し方を選んでください')
        const content = isText() ? text.value.toWellFormed() : files
        if (content.length === 0) {
          if (isText()) text.focus()
          throw new RequestError('input', isText() ? '文章を入力してください' : 'ファイルを追加してください')
        }
        const request = { image: photo, content, mode: chosen, settings: settings(chosen), passphrase: secret.read() }
        started = true
        return request
      },
      async (request) => {
        const report = await client.request('embed', request)
        const { capacity, recommended, stored, kind } = report
        describe({ capacity, recommended, stored, kind })
        showResult(result, saved, request, report)
        // 表示を待つ間に中止できるように見えないよう、処理はここで終える
        void showOutput(report.image)
      },
    ).finally(() => {
      busy = false
      // 中止や失敗の後は、容量の表示を現在の設定に合わせ直す
      if (started && result.hidden) void refresh()
    })
  })
}

/** 文章の場合は、バイト数の代わりに、あと何文字書けるかで示す */
function describeText(length: number, stored: number | null, { capacity, recommended }: CapacityReport): HTMLElement[] {
  /** 目安なので、大きな数は 2 桁に丸める */
  const about = (value: number) => `約 ${Number(value < 100 ? value : value.toPrecision(2)).toLocaleString('ja-JP')} 文字`
  if (stored === null) {
    // 日本語は 1 文字 2 バイト。先頭の 2 バイトは、文章であることを示すために使う
    const fits = (limit: number) => about(Math.max(0, Math.floor((limit - 2) / 2)))
    const lines = [make('span', {}, `日本語で${fits(capacity)}まで入ります`)]
    if (recommended < capacity) lines.push(make('span', {}, `きれいに仕上げるなら${fits(recommended)}まで`))
    return lines
  }
  const perCharacter = Math.max(1, (stored - 2) / length)
  if (stored > capacity) return [make('span', { className: 'problem' }, `${about(Math.ceil((stored - capacity) / perCharacter))}多すぎます`)]
  const lines = [make('span', {}, `あと${about(Math.floor((capacity - stored) / perCharacter))}`)]
  if (stored > recommended) lines.push(make('span', {}, HEAVY_NOTE))
  return lines
}

/** 形式に合う拡張子を付け、元の写真と取り違えない名前にする */
function outputName(original: string, isPng: boolean): string {
  return `${original.replace(/\.[^.]*$/, '')}-out.${isPng ? 'png' : 'jpg'}`
}

function showResult(result: HTMLElement, saved: SavedFiles, request: Requests['embed'], report: EmbedReport): void {
  saved.clear(result)
  const notes = [...(request.mode === 'sns' ? SNS_NOTES : FILE_NOTES), ...report.notices.map(forScreen)]
  result.replaceChildren(
    make('h2', {}, '埋め込みました。取り出しも確認済みです'),
    ...saveControls(saved, request, report.image),
    make('ul', { className: 'notes' }, ...notes.map((note) => make('li', {}, note))),
  )
  if (report.simulation.length > 0) result.append(trials(report.simulation))
  result.hidden = false
}

/** 保存のボタン。iPhone では、写真ライブラリとファイルのどちらにも保存できるようにする */
function saveControls(saved: SavedFiles, { image, mode }: Requests['embed'], data: Uint8Array): HTMLElement[] {
  const isPng = data[0] === 0x89
  const name = outputName(image.name, isPng)
  const file = new File([new Uint8Array(data)], name, { type: isPng ? 'image/png' : 'image/jpeg' })
  const hint = make('p', { className: 'steps' }, '「写真に保存」を押したら、開いたメニューで「画像を保存」を選びます')
  // 写真アプリから送ると変換されやすいので、ファイルで送る場合はファイルへの保存を主にする
  const toPhotos = photosButton(file, mode === 'sns' ? 'primary' : 'plain', () => {
    hint.textContent = '共有メニューを開けませんでした。「ファイルに保存」を使ってください'
  })
  if (toPhotos === null) return [saved.link(name, data, `保存(${bytes(data.length)})`, 'primary')]
  const toFiles = saved.link(name, data, 'ファイルに保存', mode === 'sns' ? 'plain' : 'primary')
  return [make('div', { className: 'actions' }, ...(mode === 'sns' ? [toPhotos, toFiles] : [toFiles, toPhotos])), hint]
}

/** 縮小と再圧縮を試した結果。要点を見出しにし、内訳は開いたときに見せる */
function trials(rows: EmbedReport['simulation']): HTMLElement {
  const passed = rows.filter((row) => row.recovered === true).length
  const verdict = (recovered: boolean | null) => (recovered === null ? '試せない' : recovered ? '取り出せた' : '取り出せない')
  return make(
    'details',
    { className: 'trials' },
    make('summary', {}, `縮小と再圧縮を ${rows.length} 通り試し、${passed} 通りで取り出せました`),
    make(
      'table',
      {},
      make(
        'tbody',
        {},
        ...rows.map(({ name, recovered }) =>
          make('tr', {}, make('th', { scope: 'row' }, name), make('td', { className: recovered === false ? 'lost' : '' }, verdict(recovered))),
        ),
      ),
    ),
  )
}
