/** コアとブラウザ標準の画像 API を、画面を通さずにブラウザの中で直接動かして確かめる(§13 の 4 と 7) */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import type { Page } from 'playwright-core'
import sharp from 'sharp'
import { createServer, type ViteDevServer } from 'vite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { sharpCodec } from '../src/cli/sharp-codec.ts'
import { embedSns, extract } from '../src/core/stego.ts'
import type { PageFunctions } from './browser-page.ts'
import { launchBrowser } from './browser.ts'
import { randomData, scene } from './helpers.ts'

const root = path.join(import.meta.dirname, '..')
const vectors = path.join(root, 'test/vectors')
const browser = await launchBrowser()

const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64')

describe.skipIf(browser === null)('ブラウザの中のコア', () => {
  let server: ViteDevServer
  let page: Page
  const files = [{ name: 'a', data: randomData(80, 2) }]

  beforeAll(async () => {
    server = await createServer({ root, configFile: false, logLevel: 'error', server: { port: 0 }, optimizeDeps: { noDiscovery: true } })
    await server.listen()
    page = await browser!.newPage()
    const origin = server.resolvedUrls!.local[0]
    await page.route(`${origin}blank`, (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }))
    await page.goto(`${origin}blank`)
    await page.addScriptTag({ type: 'module', url: '/test/browser-page.ts' })
    await page.waitForFunction(() => 'stegoTest' in window)
  }, 120_000)

  afterAll(async () => {
    await browser?.close()
    await server?.close()
  })

  /** browser-page.ts の関数を呼ぶ */
  function call<K extends keyof PageFunctions>(name: K, ...args: Parameters<PageFunctions[K]>): Promise<Awaited<ReturnType<PageFunctions[K]>>> {
    return page.evaluate(
      ([key, list]) => (window as unknown as { stegoTest: Record<string, (...a: unknown[]) => unknown> }).stegoTest[key](...list),
      [name, args] as [string, unknown[]],
    ) as Promise<Awaited<ReturnType<PageFunctions[K]>>>
  }

  const { file, sns } = JSON.parse(readFileSync(path.join(vectors, 'vectors.json'), 'utf8'))
  it.each([...file.map((v: object) => ['file', v]), ...sns.map((v: object) => ['sns', v])])(
    '固定テストベクトルの、鍵、配置、ヘッダ、各セグメントの値が一致する(%s)',
    async (kind, { image, passphrase, ...expected }) => {
      expect(await call('describe', kind, base64(readFileSync(path.join(vectors, image))), passphrase), image).toEqual(expected)
    },
  )

  const embedInBrowser = async (image: Uint8Array) =>
    new Uint8Array(Buffer.from(await call('embed', base64(image), base64(files[0].data)), 'base64'))

  const photo = (width: number, height: number) =>
    sharp(scene(width, height, 3), { raw: { width, height, channels: 3 } }).jpeg({ quality: 92 })

  /** 両方の環境で作った出力を、両方の環境で読む */
  async function checkBothWays(image: Uint8Array, label: string) {
    const outputs = { browser: await embedInBrowser(image), node: (await embedSns(image, files, { passphrase: null, codec: sharpCodec, robust: true })).image }
    for (const [source, output] of Object.entries(outputs)) {
      const { width, height } = await sharp(output).metadata()
      const long = Math.max(width, height)
      for (const edge of [2048, 720].filter((e) => e < long).concat(long)) {
        const short = (Math.min(width, height) * edge) / long
        for (const s of new Set([Math.floor(short), Math.ceil(short)])) {
          const [w, h] = width >= height ? [edge, s] : [s, edge]
          const posted = new Uint8Array(await sharp(output).resize(w, h, { fit: 'fill' }).jpeg({ quality: 75 }).toBuffer())
          const name = `${label} ${source} ${w}×${h}`
          expect(await extract(posted, { passphrase: null, codec: sharpCodec }), `${name} → node`).toEqual(files)
          expect(await call('extract', base64(posted)), `${name} → browser`).toBe(base64(files[0].data))
        }
      }
    }
    return outputs
  }

  it.each([[1200, 1200], [1201, 1200], [1200, 1201], [720, 480], [2300, 1533]])(
    '%i×%i を、短辺の切り捨てと切り上げの両方で相互に読める',
    async (width, height) => {
      await checkBothWays(new Uint8Array(await photo(width, height).toBuffer()), 'shape')
    },
  )

  it.each([1, 2, 3, 4, 5, 6, 7, 8])('Orientation %i を同じ向きに直して、相互に読める', async (orientation) => {
    const image = new Uint8Array(await photo(900, 600).withMetadata({ orientation }).toBuffer())
    const outputs = await checkBothWays(image, `orientation ${orientation}`)
    const [a, b] = [await sharp(outputs.browser).raw().toBuffer(), await sharp(outputs.node).raw().toBuffer()]
    expect(a.length).toBe(b.length)
    expect(a.reduce((sum, v, i) => sum + Math.abs(v - b[i]), 0) / a.length).toBeLessThan(3)
  })
})
