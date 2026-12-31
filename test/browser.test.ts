import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { Page } from 'playwright-core'
import sharp from 'sharp'
import { build, preview, type PreviewServer } from 'vite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { sharpCodec } from '../src/cli/sharp-codec.ts'
import { TRANSFORMS } from '../src/core/sns/simulate.ts'
import { embed, embedSns, extract, type Content, type StegoFile } from '../src/core/stego.ts'
import { launchBrowser } from './browser.ts'
import { randomData, samplePng, scene } from './helpers.ts'
import { describeFiles } from './vectors.ts'

const root = path.join(import.meta.dirname, '..')
const vectors = path.join(root, 'test/vectors')

const browser = await launchBrowser()

describe.skipIf(browser === null)('ブラウザ', () => {
  let server: PreviewServer
  let page: Page
  let folder: string
  const problems: string[] = []
  const passphrase = 'ブラウザとの相互運用'
  const files = [{ name: 'メモ.txt', data: randomData(120, 6) }]

  beforeAll(async () => {
    folder = mkdtempSync(path.join(tmpdir(), 'stego-web-'))
    await build({ root: path.join(root, 'src/web'), configFile: path.join(root, 'vite.config.ts'), logLevel: 'error', build: { outDir: path.join(folder, 'site') } })
    server = await preview({ root, configFile: false, logLevel: 'error', build: { outDir: path.join(folder, 'site') }, preview: { port: 0 } })
    page = await browser!.newPage()
    page.on('console', (message) => message.type() === 'error' && problems.push(message.text()))
    page.on('pageerror', (error) => problems.push(String(error)))
    const origin = server.resolvedUrls!.local[0]
    // 同じサイトの中でも、ページを開くための静的なファイルのほかは読みに行かない
    page.on('request', (request) => {
      const url = request.url()
      const known = url === origin || /^assets\/index-[\w-]+\.(js|css)$/.test(url.slice(origin.length))
      if (!/^(blob:|data:)/.test(url) && !(url.startsWith(origin) && known)) problems.push(`想定外の通信: ${url}`)
    })
    await page.goto(origin)
  }, 120_000)

  afterAll(async () => {
    await browser?.close()
    await server?.close()
    rmSync(folder, { recursive: true, force: true })
  })

  const asUpload = (name: string, data: Uint8Array) => ({ name, mimeType: 'application/octet-stream', buffer: Buffer.from(data) })

  async function savedBy(click: () => Promise<void>): Promise<Uint8Array> {
    const [download] = await Promise.all([page.waitForEvent('download'), click()])
    return new Uint8Array(readFileSync(await download.path()))
  }

  async function embedInBrowser(name: string, image: Uint8Array, mode: 'file' | 'sns', robust = false): Promise<Uint8Array> {
    await page.reload()
    await page.setInputFiles('#embed-image', asUpload(name, image))
    await page.click(`#mode-${mode}`)
    await page.click('#content-files')
    await page.setInputFiles('#embed-files', files.map((file) => asUpload(file.name, file.data)))
    await page.fill('#embed-passphrase', passphrase)
    if (robust) {
      await page.click('#embed-details')
      await page.click('#robust')
    }
    await page.click('#embed-submit')
    await page.waitForSelector('#embed-result, #embed-message[data-error]')
    expect(await page.textContent('#embed-message')).toBe('')
    return savedBy(() => page.click('#embed-result a'))
  }

  async function extractInBrowser(name: string, image: Uint8Array, pass: string | null): Promise<Content> {
    if (await page.isHidden('#panel-extract')) await page.getByRole('tab', { name: '取り出す' }).click()
    await page.setInputFiles('#extract-image', asUpload(name, image))
    await page.click(`#extract-lock-${pass === null ? 'public' : 'passphrase'}`)
    if (pass !== null) await page.fill('#extract-passphrase', pass)
    await page.click('#extract-submit')
    await page.waitForSelector('#extract-result, #extract-message[data-error]')
    if ((await page.locator('#extract-result').count()) === 0) throw new Error((await page.textContent('#extract-message'))!)
    if ((await page.locator('#extract-result textarea').count()) > 0) return page.inputValue('#extract-result textarea')
    const links = await page.locator('#extract-list a').all()
    const restored = []
    for (const link of links) {
      restored.push({ name: (await link.getAttribute('download'))!, data: await savedBy(() => link.click()) })
    }
    return restored
  }

  const photo = (width: number, height: number) =>
    sharp(scene(width, height, 3), { raw: { width, height, channels: 3 } }).jpeg({ quality: 92 }).toBuffer()

  it.each(['photo.png', 'photo.jpg'])('ファイルモードの %s を、CLI と相互に読める', async (name) => {
    const image = name.endsWith('.png') ? samplePng(240, 160) : new Uint8Array(await photo(400, 300))
    expect(await extract(await embedInBrowser(name, image, 'file'), { passphrase })).toEqual(files)
    const { image: output } = await embed(image, files, { passphrase })
    expect(await extractInBrowser(name, output, passphrase)).toEqual(files)
  })

  it.each([false, true])(
    'SNS モード(復元を優先: %s)を、4 通りの組み合わせと §9.7 の各変換で読める',
    async (robust) => {
      const image = new Uint8Array(await photo(2400, 1500))
      const outputs = {
        browser: await embedInBrowser('photo.jpg', image, 'sns', robust),
        node: (await embedSns(image, files, { passphrase, codec: sharpCodec, robust })).image,
      }
      for (const [source, output] of Object.entries(outputs)) {
        const posts = [{ name: '変換なし', data: output }]
        for (const { name, transform } of TRANSFORMS) if (robust || (transform.maxEdge ?? 1080) >= 1080) posts.push({ name, data: await sharpCodec.transform(output, transform) })
        for (const { name, data } of posts) {
          expect(await extract(data, { passphrase, codec: sharpCodec }), `${source} → node: ${name}`).toEqual(files)
          expect(await extractInBrowser('post', data, passphrase), `${source} → browser: ${name}`).toEqual(files)
        }
      }
    },
    300_000,
  )

  it('固定テストベクトルを読める', async () => {
    const { file, sns, override } = JSON.parse(readFileSync(path.join(vectors, 'vectors.json'), 'utf8'))
    for (const vector of [...file, ...sns, ...override]) {
      const restored = await extractInBrowser(vector.image, readFileSync(path.join(vectors, vector.image)), vector.passphrase)
      expect(await describeFiles(restored), vector.image).toEqual(vector.files)
    }
  })

  it('誤ったパスフレーズ、渡し方の未選択、パスフレーズの空欄では、結果を出さない', async () => {
    const { image } = await embed(samplePng(240, 160), files, { passphrase })
    await expect(extractInBrowser('a.png', image, '違う')).rejects.toThrow('取り出せませんでした')

    await page.reload()
    await page.setInputFiles('#embed-image', asUpload('a.png', samplePng(240, 160)))
    await page.click('#content-files')
    await page.setInputFiles('#embed-files', asUpload('a.txt', files[0].data))
    await page.click('#embed-submit')
    expect(await page.textContent('#embed-message')).toContain('渡し方')
    await page.click('#mode-file')
    await page.waitForFunction(() => document.querySelector('#embed-capacity')!.textContent!.includes(' / '))
    await page.click('#embed-submit')
    expect(await page.textContent('#embed-message')).toContain('パスフレーズを入力')
    // 入力漏れでは何も変わっていないので、使用量の表示を消さない
    expect(await page.textContent('#embed-capacity')).toContain(' / ')
    expect(await page.isHidden('#embed-result')).toBe(true)
  })

  it('書いた文章を、ファイルにせずに埋め込み、画面で読んでコピーできる', async () => {
    const written = '明日の待ち合わせは、\n駅前の時計台に十時です 📷'
    await page.reload()
    await page.setInputFiles('#embed-image', asUpload('a.jpg', new Uint8Array(await photo(1200, 800))))
    await page.click('#mode-sns')
    const amount = (text: string) => page.waitForFunction((t) => document.querySelector('#embed-capacity')!.textContent!.includes(t), text)
    await amount('日本語で約')
    await page.click('#embed-lock-public')
    await page.click('#embed-submit')
    expect(await page.textContent('#embed-message')).toBe('文章を入力してください')
    expect(await page.evaluate(() => document.activeElement!.id)).toBe('embed-text')

    await page.fill('#embed-text', '長'.repeat(900) + [...randomData(900, 3)].map((v) => String.fromCharCode(0x4e00 + v * 50)).join(''))
    await amount('文字多すぎます')
    await page.fill('#embed-text', written)
    await amount('あと約')
    await page.click('#embed-submit')
    await page.waitForSelector('#embed-result', { timeout: 60_000 })
    const output = await savedBy(() => page.click('#embed-result a'))
    expect(await extract(output, { passphrase: null, codec: sharpCodec })).toBe(written)

    // 書き直すと、前の結果は保存できなくなる
    await page.type('#embed-text', '!')
    expect(await page.isHidden('#embed-result')).toBe(true)

    expect(await extractInBrowser('a.jpg', output, null)).toBe(written)
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
    await page.click('#extract-copy')
    await page.waitForFunction(() => document.querySelector('#extract-copy')!.textContent === 'コピーしました')
    expect((await page.evaluate(() => navigator.clipboard.readText())).replaceAll('\r\n', '\n')).toBe(written)
    expect(new TextDecoder().decode(await savedBy(() => page.click('#extract-result a')))).toBe(written)
  })

  it('iPhone では、保存するファイルをそのまま共有メニューに渡す。使えないときはファイルに保存できる', async () => {
    const context = await browser!.newContext({
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1',
      viewport: { width: 390, height: 844 },
      hasTouch: true,
    })
    try {
      const phone = await context.newPage()
      await phone.addInitScript(() => {
        const shared: ShareData[] = []
        const failure = { name: '' }
        Object.assign(window, { shared, failure })
        navigator.canShare = (data) => data?.files?.length === 1
        navigator.share = async (data) => {
          shared.push(data!)
          if (failure.name !== '') throw new DOMException('', failure.name)
        }
      })
      type Stub = { shared: ShareData[]; failure: { name: string } }
      for (const [mode, primary] of [['sns', '写真に保存'], ['file', 'ファイルに保存']]) {
        await phone.goto(server.resolvedUrls!.local[0])
        await phone.setInputFiles('#embed-image', asUpload('IMG_1.jpg', new Uint8Array(await photo(1200, 800))))
        await phone.click(`#mode-${mode}`)
        await phone.fill('#embed-text', '十時に駅前')
        await phone.click('#embed-lock-public')
        await phone.click('#embed-submit')
        await phone.waitForSelector('#embed-result', { timeout: 60_000 })
        expect(await phone.textContent('#embed-result [data-variant=default], #embed-result a.flex-1')).toBe(primary)
        await phone.getByRole('button', { name: '写真に保存' }).click()
        const [download] = await Promise.all([phone.waitForEvent('download'), phone.click('#embed-result a')])
        const shared = await phone.evaluate(async () => {
          const [data, ...rest] = (window as unknown as Stub).shared
          const [file] = data.files!
          return { keys: Object.keys(data), rest: rest.length, name: file.name, type: file.type, bytes: [...new Uint8Array(await file.arrayBuffer())] }
        })
        const { bytes, ...about } = shared
        expect(about).toEqual({ keys: ['files'], rest: 0, name: 'IMG_1-out.jpg', type: 'image/jpeg' })
        expect(Buffer.from(bytes).equals(readFileSync(await download.path()))).toBe(true)
      }
      expect(await phone.evaluate(() => document.documentElement.scrollWidth)).toBe(390)

      const press = async (name: string) => {
        await phone.evaluate((value) => ((window as unknown as Stub).failure.name = value), name)
        await phone.getByRole('button', { name: '写真に保存' }).click()
        await phone.waitForTimeout(50)
        return phone.textContent('#save-steps')
      }
      expect(await press('AbortError')).toContain('「画像を保存」を選びます')
      expect(await press('NotAllowedError')).toContain('「ファイルに保存」を使ってください')
    } finally {
      await context.close()
    }
  })

  it('文章とファイルを切り替えても、それぞれの内容が残り、選んだほうだけを入れる', async () => {
    await page.reload()
    await page.setInputFiles('#embed-image', asUpload('a.png', samplePng(240, 160)))
    await page.click('#mode-file')
    await page.fill('#embed-text', '文章')
    await page.click('#content-files')
    expect([await page.isVisible('#embed-text'), await page.isVisible('#embed-enclosure')]).toEqual([false, true])
    await page.setInputFiles('#embed-files', asUpload('a.txt', files[0].data))
    await page.click('#content-text')
    expect(await page.inputValue('#embed-text')).toBe('文章')
    await page.click('#embed-lock-public')
    await page.click('#embed-submit')
    await page.waitForSelector('#embed-result')
    expect(await extract(await savedBy(() => page.click('#embed-result a')), { passphrase: null })).toBe('文章')
    await page.click('#content-files')
    expect(await page.locator('#embed-list li').count()).toBe(1)
  })

  it.each(['file', 'sns'])('オーバーライド(%s)にすると、入りきらなかったものが入り、CLI と相互に読める', async (mode) => {
    const big = [{ name: 'big.bin', data: randomData(mode === 'file' ? 60_000 : 3_000, 8) }]
    const image = mode === 'file' ? samplePng(240, 160) : new Uint8Array(await photo(1200, 800))
    await page.reload()
    await page.setInputFiles('#embed-image', asUpload('a.png', image))
    await page.click(`#mode-${mode}`)
    await page.click('#content-files')
    await page.setInputFiles('#embed-files', asUpload(big[0].name, big[0].data))
    const amount = (text: string) => page.waitForFunction((t) => document.querySelector('#embed-capacity')!.textContent!.includes(t), text)
    await amount('「オーバーライド」なら入ります')
    await page.click('#override')
    await amount(' / ')
    await page.click('#embed-lock-public')
    await page.click('#embed-submit')
    await page.waitForSelector('#embed-result', { timeout: 120_000 })
    expect(await page.textContent('#embed-result')).toContain('画質が下がっています')
    const output = await savedBy(() => page.click('#embed-result a'))
    expect(await extract(output, { passphrase: null, codec: sharpCodec })).toEqual(big)
    const { image: fromNode } =
      mode === 'file'
        ? await embed(image, big, { passphrase: null, override: true })
        : await embedSns(image, big, { passphrase: null, codec: sharpCodec, override: true })
    expect(await extractInBrowser('b', fromNode, null)).toEqual(big)
  }, 240_000)

  it('容量を超えると、埋め込む前に知らせる', async () => {
    await page.reload()
    await page.setInputFiles('#embed-image', asUpload('a.png', samplePng(240, 160)))
    await page.click('#mode-file')
    await page.waitForFunction(() => document.querySelector('#embed-capacity')!.textContent!.includes('まで入ります'))
    await page.click('#content-files')
    await page.setInputFiles('#embed-files', asUpload('big.bin', randomData(50_000)))
    await page.waitForFunction(() => document.querySelector('#embed-capacity')!.textContent!.includes('入りきりません'))
  })

  /** 結果が出る前の状態で止めておくための、時間のかかる写真 */
  const slow = async () => new Uint8Array(await photo(3000, 2000))

  async function startEmbedding(image: Uint8Array): Promise<void> {
    await page.reload()
    await page.setInputFiles('#embed-image', asUpload('a.jpg', image))
    await page.click('#mode-file')
    await page.click('#content-files')
    await page.setInputFiles('#embed-files', [asUpload('a.txt', randomData(50)), asUpload('b.txt', randomData(60))])
    await page.click('#embed-lock-public')
    await page.click('#embed-submit')
  }

  it('処理中は、中止のほかに何も変更できない。終わると元に戻る', async () => {
    await startEmbedding(await slow())
    const enabled = () =>
      page.$$eval('#panel-embed :is(button, input, select, textarea)', (all) => all.filter((e) => !e.matches(':disabled')).map((e) => e.id))
    expect(await enabled()).toEqual(['embed-cancel'])
    expect(await page.evaluate(() => document.activeElement!.id)).toBe('embed-cancel')
    await page.waitForSelector('#embed-result', { timeout: 60_000 })
    expect((await enabled()).length).toBeGreaterThan(15)

    // 設定を変えると、変更前の結果は保存できなくなる
    await page.click('#embed-lock-passphrase')
    expect(await page.isHidden('#embed-result')).toBe(true)
    expect(await page.locator('#embed-result a').count()).toBe(0)
  })

  it('中止すると結果は出ず、そのままやり直せる', async () => {
    await startEmbedding(await slow())
    await page.click('#embed-cancel')
    await page.waitForFunction(() => document.querySelector('#embed-message')!.textContent === '中止しました')
    expect(await page.isHidden('#embed-result')).toBe(true)
    await page.waitForFunction(() => document.querySelector('#embed-capacity')!.textContent!.includes(' / '))
    await page.click('#embed-submit')
    await page.waitForSelector('#embed-result', { timeout: 60_000 })
  })

  it('片方のタブで成功しても、もう片方の保存リンクは使える', async () => {
    await startEmbedding(new Uint8Array(await photo(400, 300)))
    await page.waitForSelector('#embed-result')
    const output = await savedBy(() => page.click('#embed-result a'))
    const restored = (await extractInBrowser('a.jpg', output, null)) as StegoFile[]
    expect(restored.map((f) => f.name)).toEqual(['a.txt', 'b.txt'])
    await page.getByRole('tab', { name: '埋め込む' }).click()
    expect(await savedBy(() => page.click('#embed-result a'))).toEqual(output)
    await page.getByRole('tab', { name: '取り出す' }).click()
    expect(await savedBy(() => page.locator('#extract-list a').first().click())).toEqual(restored[0].data)
  })

  it('別の写真を選んだ瞬間に、前の結果は保存できなくなる', async () => {
    await startEmbedding(new Uint8Array(await photo(400, 300)))
    await page.waitForSelector('#embed-result')
    await page.evaluate(() => (HTMLImageElement.prototype.decode = () => new Promise((done) => setTimeout(done, 1500))))
    await page.setInputFiles('#embed-image', asUpload('b.jpg', new Uint8Array(await photo(420, 300))))
    expect(await page.locator('#embed-result a').count()).toBe(0)

    // 表示が遅れて終わっても、その間に出たエラーは消えない
    await page.click('#embed-lock-passphrase')
    await page.click('#embed-submit')
    await page.waitForFunction(() => document.querySelector('#embed-caption')!.textContent!.includes('420×300'))
    expect(await page.textContent('#embed-message')).toContain('パスフレーズを入力')
  })

  it('写真には何も重ねず、埋め込み後は、保存される画像と元の写真を切り替えて見比べられる', async () => {
    await page.reload()
    await page.setInputFiles('#embed-image', asUpload('a.jpg', new Uint8Array(await photo(400, 300))))
    await page.click('#mode-file')
    await page.click('#content-files')
    await page.setInputFiles('#embed-files', asUpload('a.txt', randomData(500)))
    await page.click('#embed-lock-public')
    await page.waitForSelector('#embed-usage')
    const shown = () => page.$$eval('#panel-embed .photo > img', (all) => all.filter((e) => e.checkVisibility({ visibilityProperty: true })).map((e) => e.id))
    expect(await shown()).toEqual(['embed-preview'])
    expect(await page.isHidden('#embed-views')).toBe(true)

    await page.click('#embed-submit')
    await page.waitForSelector('#embed-views')
    expect(await shown()).toEqual(['embed-output'])
    const displayed = await page.$eval('#embed-output', async (img) => {
      const context = new OffscreenCanvas(400, 300).getContext('2d')!
      context.drawImage(img as HTMLImageElement, 0, 0)
      return [...context.getImageData(0, 0, 400, 300).data]
    })
    const output = await savedBy(() => page.click('#embed-result a'))
    const pixels = await sharp(output).ensureAlpha().raw().toBuffer()
    // 復号器の違いによる丸めの差だけを許す
    expect(displayed.reduce((sum, v, i) => sum + Math.abs(v - pixels[i]), 0) / pixels.length).toBeLessThan(1)

    await page.click('#embed-views label:first-child')
    expect(await shown()).toEqual(['embed-preview'])
    await page.click('#embed-lock-passphrase')
    expect([await page.isHidden('#embed-views'), await shown()]).toEqual([true, ['embed-preview']])
  })

  it('透過画像の後ろは、板の奥の色が透けず、均一な白になる', async () => {
    await page.reload()
    const clear = await sharp({ create: { width: 400, height: 300, channels: 4, background: '#0000' } }).png().toBuffer()
    await page.setInputFiles('#embed-image', asUpload('clear.png', clear))
    await page.waitForFunction(() => document.querySelector('#embed-caption')!.textContent!.includes('400×300'))
    const { data } = await sharp(await page.locator('#embed-preview').screenshot()).removeAlpha().raw().toBuffer({ resolveWithObject: true })
    expect(data.every((value) => value === 255)).toBe(true)
  })

  it('写真に固有の注意は必ず見せ、決まった説明はたたんでおく', async () => {
    await startEmbedding(new Uint8Array(await sharp(await photo(1200, 800)).jpeg({ progressive: true }).withExif({ IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '35/1 40/1 0/1' } }).toBuffer()))
    await page.waitForSelector('#embed-result', { timeout: 60_000 })
    const text = () => page.textContent('#embed-result')
    expect(await text()).toContain('撮影場所(GPS)')
    expect(await text()).not.toContain('プログレッシブ')
    await page.click('#embed-notes')
    expect(await text()).toContain('プログレッシブ')
    expect(await text()).toContain('元の写真は公開しないでください')
  })

  it('元の写真の表示が遅れても、埋め込み後の画像と見比べられる', async () => {
    await page.reload()
    await page.evaluate(() => {
      const decode = HTMLImageElement.prototype.decode
      HTMLImageElement.prototype.decode = function () {
        return this.id === 'embed-preview' ? new Promise((done) => ((window as unknown as { release: () => void }).release = done)) : decode.call(this)
      }
    })
    await page.setInputFiles('#embed-image', asUpload('a.jpg', new Uint8Array(await photo(400, 300))))
    await page.click('#mode-file')
    await page.click('#content-files')
    await page.setInputFiles('#embed-files', asUpload('a.txt', randomData(50)))
    await page.click('#embed-lock-public')
    await page.click('#embed-submit')
    await page.waitForSelector('#embed-result')
    // 結果が出た後は、中止できるように見せない
    expect([await page.isHidden('#embed-cancel'), await page.isHidden('#embed-views')]).toEqual([true, true])
    await page.evaluate(() => (window as unknown as { release: () => void }).release())
    await page.waitForSelector('#embed-views')
    expect(await page.isVisible('#embed-output')).toBe(true)
  })

  it('画像の種類を見分けて表示し、選び直せる', async () => {
    await page.reload()
    const drawing = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="900" height="600"><rect width="900" height="600" fill="#fff"/><circle cx="450" cy="300" r="200" fill="none" stroke="#000" stroke-width="8"/></svg>')
    const detected = (text: string) => page.waitForFunction((t) => document.querySelector<HTMLSelectElement>('#kind')!.options[0].text === t, text)
    await page.setInputFiles('#embed-image', asUpload('drawing.png', await sharp(drawing).png().toBuffer()))
    await page.click('#mode-file')
    await page.click('#embed-details')
    await detected('自動(白黒の線画)')
    await page.click('#content-files')
    await page.setInputFiles('#embed-files', asUpload('a.txt', randomData(50)))
    await page.click('#embed-lock-public')
    await page.click('#embed-submit')
    await page.waitForSelector('#embed-result')
    expect(await page.textContent('#embed-result')).toContain('写真のほうが向いています')
    await page.selectOption('#kind', 'photo')
    await page.waitForFunction(() => document.querySelector('#embed-capacity')!.textContent!.includes(' / '))
    // SNS モードの処理は種類によらない。注意は、画面の設定の名前で案内する
    await page.click('#mode-sns')
    await page.waitForFunction(() => document.querySelector('#embed-capacity')!.textContent!.includes(' / '))
    expect(await page.locator('#kind').count()).toBe(0)
    await page.click('#embed-submit')
    await page.waitForSelector('#embed-result', { timeout: 60_000 })
    expect(await page.textContent('#embed-result')).not.toContain('--')
  })

  it('SNS の設定が不正でも、ファイルモードには影響しない', async () => {
    await page.reload()
    await page.setInputFiles('#embed-image', asUpload('a.png', samplePng(240, 160)))
    await page.click('#mode-sns')
    await page.click('#embed-details')
    await page.fill('#max-edge', '1')
    await page.press('#max-edge', 'Tab')
    await page.waitForFunction(() => document.querySelector('#edge-error')!.textContent!.includes('512 から'))
    await page.click('#mode-file')
    await page.waitForFunction(() => document.querySelector('#embed-capacity')!.textContent!.includes('まで入ります'))
  })

  it('計算用の Worker にも、通信の禁止が及ぶ', async () => {
    await page.reload()
    await page.setInputFiles('#embed-image', asUpload('a.png', samplePng(240, 160)))
    await page.click('#mode-file')
    await page.waitForFunction(() => document.querySelector('#embed-capacity')!.textContent!.includes('まで入ります'))
    const target = server.resolvedUrls!.local[0]
    const attempt = (url: string) => fetch(url).then(() => 'つながった', () => '拒否された')
    const expected = problems.length
    expect(await page.evaluate(attempt, target)).toBe('拒否された')
    expect(page.workers()).toHaveLength(1)
    expect(await page.workers()[0].evaluate(attempt, target)).toBe('拒否された')
    // わざと起こした CSP 違反の記録は除く
    problems.splice(expected)
  })

  it('ブラウザで扱えない大きさの写真は、復号せずに、または空の画像と気づいて止める', async () => {
    const wide = (width: number, height: number) =>
      sharp({ create: { width, height, channels: 3, background: '#57a' }, limitInputPixels: false }).png().toBuffer()
    for (const [width, height, reason] of [[65_536, 2, /大きさを超えて|小さすぎるか細長すぎ/], [12_000, 9_000, /大きすぎます/]] as const) {
      await page.reload()
      await page.setInputFiles('#embed-image', asUpload('wide.png', await wide(width, height)))
      await page.click('#mode-sns')
      await page.waitForFunction(() => document.querySelector('#embed-caption .problem') !== null, undefined, { timeout: 60_000 })
      expect(await page.textContent('#embed-caption')).toMatch(reason)
      expect(await page.isHidden('#embed-preview')).toBe(width * height > 100_000_000)
    }
  })

  it('狭い画面で長いファイル名でも横にはみ出さず、写真を選んだ後も欄の名前が残る', async () => {
    await page.setViewportSize({ width: 390, height: 844 })
    try {
      const name = `${'long-name'.repeat(18)}.png`
      await embedInBrowser(name, samplePng(240, 160), 'file')
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390)
      expect(await page.getByLabel('写真を選ぶ', { exact: true }).count()).toBe(1)
    } finally {
      await page.setViewportSize({ width: 1280, height: 720 })
    }
  })

  it('想定外の通信、スクリプトのエラー、CSP 違反がない', () => {
    expect(problems).toEqual([])
  })

  // 見た目の確認用: STEGO_SHOTS にフォルダーを指定したときだけ、画面を保存する
  it.runIf(process.env.STEGO_SHOTS)('画面を保存する', async () => {
    const shots = process.env.STEGO_SHOTS!
    const image = readFileSync(process.env.STEGO_PHOTO!)
    const shot = async (name: string) => writeFileSync(path.join(shots, `${name}.png`), await page.screenshot({ fullPage: true }))
    for (const [label, width, scheme] of [['wide', 1280, 'light'], ['narrow', 390, 'light'], ['dark', 1280, 'dark']] as const) {
      await page.setViewportSize({ width, height: 860 })
      await page.emulateMedia({ colorScheme: scheme })
      await page.reload()
      await shot(`${label}-empty`)
      await page.setInputFiles('#embed-image', asUpload('photo.jpg', image))
      await page.click('#mode-file')
      await page.click('#content-files')
    await page.setInputFiles('#embed-files', asUpload('設計メモ.pdf', randomData(26_000)))
      await page.waitForFunction(() => document.querySelector('#embed-capacity')!.textContent!.includes(' / '))
      await shot(`${label}-filled`)
      await page.click('#mode-sns')
      await page.waitForFunction(() => document.querySelector('#embed-capacity')!.textContent!.includes('入りきりません'))
      await page.click('#embed-list button')
      await page.click('#content-files')
    await page.setInputFiles('#embed-files', asUpload('url.txt', randomData(200)))
      await page.fill('#embed-passphrase', 'x')
      await page.click('#embed-submit')
      await page.waitForSelector('#embed-result')
      await shot(`${label}-result`)
    }
  })
})
