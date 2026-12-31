import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import sharp from 'sharp'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { concat } from '../src/core/bytes.ts'
import { Stream } from '../src/core/crypto.ts'
import { checkBeforeDecoding } from '../src/core/image-info.ts'
import { decodeJpeg, type JpegImage } from '../src/core/jpeg/codec.ts'
import { openJpegCover } from '../src/core/jpeg/cover.ts'
import { encodeJpeg } from '../src/core/jpeg/encode.ts'
import { embed, extract } from '../src/core/stego.ts'
import { randomData, scene } from './helpers.ts'

const root = path.join(import.meta.dirname, '..')
const python = ['.venv/Scripts/python.exe', '.venv/bin/python'].map((p) => path.join(root, p)).find(existsSync)
const reference = path.join(root, 'tools/jpeg_ref.py')

/** jpeg_ref.py の digest と同じ形式で、係数と量子化表を要約する */
function digest({ width, height, components }: JpegImage) {
  const coefficients = createHash('sha256')
  const quant = createHash('sha256')
  for (const c of components) {
    for (let y = 0; y < c.rows; y++) {
      coefficients.update(new Uint8Array(c.coefficients.slice(y * c.stride * 64, (y * c.stride + c.columns) * 64).buffer))
    }
    quant.update(new Uint8Array(c.quant.slice().buffer))
  }
  return {
    width,
    height,
    blocks: components.map((c) => [c.rows, c.columns]),
    coefficients: coefficients.digest('hex'),
    quant: quant.digest('hex'),
  }
}

const decode = (bytes: Uint8Array) => decodeJpeg(bytes, () => {})

/** libjpeg との係数の照合。Python の仮想環境(jpeglib、Pillow)がない環境では省く */
describe.skipIf(python === undefined)('libjpeg との照合', () => {
  let folder: string
  let names: string[]

  function libjpeg(files: string[]): unknown[] {
    const lines: string[] = []
    // Windows のコマンドラインの長さに収める
    for (let i = 0; i < files.length; i += 100) {
      const paths = files.slice(i, i + 100).map((name) => path.join(folder, name))
      lines.push(...execFileSync(python!, [reference, 'digest', ...paths], { encoding: 'utf8' }).trim().split('\n'))
    }
    return lines.map((line) => JSON.parse(line))
  }

  beforeAll(async () => {
    folder = mkdtempSync(path.join(tmpdir(), 'stego-jpeg-'))
    execFileSync(python!, [reference, 'corpus', folder])
    // mozjpeg は、画像ごとに選んだ別の走査構成のプログレッシブを出す
    for (const [i, quality] of [40, 75, 95].entries()) {
      const image = sharp(scene(203, 151, 3, i + 1), { raw: { width: 203, height: 151, channels: 3 } })
      await image.clone().jpeg({ quality, mozjpeg: true }).toFile(path.join(folder, `moz${i}-420.jpg`))
      await image.clone().jpeg({ quality, mozjpeg: true, chromaSubsampling: '4:4:4' }).toFile(path.join(folder, `moz${i}-444.jpg`))
    }
    names = readdirSync(folder)
  }, 120_000)

  afterAll(() => rmSync(folder, { recursive: true, force: true }))

  it('全実ブロックの 64 係数と量子化表が一致する', () => {
    expect(names.length).toBeGreaterThan(300)
    const expected = libjpeg(names)
    for (const [i, name] of names.entries()) {
      expect(digest(decode(readFileSync(path.join(folder, name)))), name).toEqual(expected[i])
    }
  })

  /** 元の係数と比べて、求めた AC だけが ±1 変わり、DC、量子化表、対象外のブロックが同じであること */
  function checkChanges(before: JpegImage, after: JpegImage, change: Uint8Array, name: string): void {
    let element = 0
    let wrong = 0
    for (const [c, component] of before.components.entries()) {
      const other = after.components[c]
      expect([...other.quant], name).toEqual([...component.quant])
      for (let y = 0; y < component.rows; y++) {
        for (let x = 0; x < component.columns; x++) {
          const at = (y * component.stride + x) * 64
          const was = component.coefficients.subarray(at, at + 64)
          const now = other.coefficients.subarray(at, at + 64)
          const active = was.subarray(1).some((v) => v !== 0)
          if (was[0] !== now[0]) wrong++
          for (let k = 1; k < 64; k++) if (Math.abs(now[k] - was[k]) !== (active ? change[element + k - 1] : 0)) wrong++
          if (active) element += 63
        }
      }
    }
    expect([wrong, element], name).toEqual([0, change.length])
  }

  it('RST の前に埋め草の 0xFF があっても、ファイルモードと SNS モードの検査の両方で読める', () => {
    const restarting = names.filter((name) => /-r[12]-/.test(name))
    let padded = 0
    for (const name of restarting) {
      const bytes = readFileSync(path.join(folder, name))
      const at = bytes.indexOf(Uint8Array.of(0xff, 0xd0), bytes.indexOf(Uint8Array.of(0xff, 0xda)))
      if (at < 0) continue
      padded++
      const image = concat(bytes.subarray(0, at), Uint8Array.of(0xff, 0xff), bytes.subarray(at))
      expect(digest(decode(image)), name).toEqual(digest(decode(bytes)))
      expect(() => checkBeforeDecoding(image, 'JPEG'), name).not.toThrow()
    }
    expect(padded).toBeGreaterThan(50)
  })

  it('可逆にプログレッシブへ変換された画像からも取り出せる', async () => {
    const files = [{ name: 'a.bin', data: randomData(400) }]
    const { image } = await embed(readFileSync(path.join(folder, '160x120-420-r0-base-q92.jpg')), files, { passphrase: null })
    writeFileSync(path.join(folder, 'embedded.jpg'), image)
    execFileSync(python!, [reference, 'progressive', path.join(folder, 'embedded.jpg'), path.join(folder, 'embedded-prog.jpg')])
    const converted = readFileSync(path.join(folder, 'embedded-prog.jpg'))
    expect(decode(converted).progressive).toBe(true)
    expect(await extract(converted, { passphrase: null })).toEqual(files)
  })

  it('無変更の再符号化と、全要素を変更した出力を、libjpeg が同じ係数で読む', () => {
    const outputs: string[] = []
    const expected: unknown[] = []
    const add = (name: string, bytes: Uint8Array, digested: unknown) => {
      writeFileSync(path.join(folder, name), bytes)
      outputs.push(name)
      expected.push(digested)
    }
    for (const name of names) {
      const bytes = readFileSync(path.join(folder, name))
      const image = decode(bytes)
      add(`same-${name}`, encodeJpeg(image, image.segments), digest(image))

      const cover = openJpegCover(bytes)
      const change = randomData(cover.parity.length, 7).map((v) => v & 1)
      const changed = cover.write(change, new Stream(new Uint8Array(32)))
      const after = decode(changed)
      checkChanges(image, after, change, name)
      add(`changed-${name}`, changed, digest(after))
    }
    // 1 つの MCU に収まらない標本化比は、成分ごとの走査に分けて書く
    const base = decode(readFileSync(path.join(folder, '160x120-444-r0-base-q92.jpg')))
    const wide = { ...base, components: base.components.map((c) => ({ ...c, h: 2, v: 2 })) }
    add('split-scans.jpg', encodeJpeg(wide, []), digest(wide))
    expect(digest(decode(readFileSync(path.join(folder, 'split-scans.jpg'))))).toEqual(digest(wide))
    expect(libjpeg(outputs)).toEqual(expected)
  })
})
