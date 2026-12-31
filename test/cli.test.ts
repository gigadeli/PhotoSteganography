import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { zlibSync } from 'fflate'
import sharp from 'sharp'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { writeExtractedFiles } from '../src/cli/files.ts'
import { concat } from '../src/core/bytes.ts'
import { embed } from '../src/core/stego.ts'
import { randomData, rawChunk, samplePng, scene } from './helpers.ts'

const MAIN = fileURLToPath(new URL('../src/cli/main.ts', import.meta.url))
const encoder = new TextEncoder()

interface CliResult {
  code: number | null
  stdout: string
  stderr: string
}

/** 実際に node src/cli/main.ts を起動する。標準入出力はパイプなので非 TTY */
function runCli(args: string[]): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [MAIN, ...args], { stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk
    })
    child.on('error', reject)
    child.on('close', (code) => resolve({ code, stdout, stderr }))
    child.stdin.end()
  })
}

describe('CLI', () => {
  let tmp: string

  beforeEach(async () => {
    tmp = await mkdtemp(path.join(os.tmpdir(), 'stego-cli-'))
  })

  afterEach(async () => {
    await rm(tmp, { recursive: true, force: true })
  })

  async function saveImage(name = 'image.png', bytes: Uint8Array = samplePng(160, 120)): Promise<string> {
    const file = path.join(tmp, name)
    await writeFile(file, bytes)
    return file
  }

  async function saveText(name: string, text: string): Promise<string> {
    const file = path.join(tmp, name)
    await writeFile(file, text, 'utf8')
    return file
  }

  function sorted(names: string[]): string[] {
    return [...names].sort()
  }

  it('複数ファイルと日本語名を CRLF 付きの --pass-file で往復できる', async () => {
    const image = await saveImage()
    const memoText = 'こんにちは\n'.repeat(10)
    const memo = await saveText('日本語 メモ.txt', memoText)
    const binData = Buffer.from([0, 1, 2, 255, 128])
    const bin = path.join(tmp, 'データ.bin')
    await writeFile(bin, binData)
    const pass = path.join(tmp, 'pass.txt')
    await writeFile(pass, '正しい馬のパスフレーズ\r\n', 'utf8')

    const out = path.join(tmp, 'out.png')
    const embedded = await runCli(['embed', image, memo, bin, '-o', out, '--mode', 'file', '--pass-file', pass])
    expect(embedded.code, embedded.stderr).toBe(0)
    expect(existsSync(out)).toBe(true)
    expect(embedded.stdout).toContain(out)
    expect(embedded.stdout).toMatch(/埋め込み量/)
    expect(embedded.stderr).toContain('「ファイル」として送')

    const dest = path.join(tmp, '取り出し')
    const extracted = await runCli(['extract', out, '-d', dest, '--pass-file', pass])
    expect(extracted.code, extracted.stderr).toBe(0)
    expect(await readFile(path.join(dest, '日本語 メモ.txt'), 'utf8')).toBe(memoText)
    expect(await readFile(path.join(dest, 'データ.bin'))).toEqual(binData)
    expect(sorted(await readdir(dest))).toEqual(sorted(['日本語 メモ.txt', 'データ.bin']))
    expect(extracted.stdout).toContain('日本語 メモ.txt')
    expect(extracted.stdout).toContain('データ.bin')
  })

  it('--no-passphrase で往復でき、誰でも取り出せる旨を表示する', async () => {
    const image = await saveImage()
    const memoText = '公開メモ'
    const memo = await saveText('memo.txt', memoText)
    const out = path.join(tmp, 'out.png')

    const embedded = await runCli([
      'embed',
      image,
      memo,
      '-o',
      out,
      '--mode',
      'file',
      '--no-passphrase',
      '--strip-extras',
      '--strip-metadata',
      '--discard-provenance',
    ])
    expect(embedded.code, embedded.stderr).toBe(0)
    expect(embedded.stderr).toContain('誰でも取り出せる')

    const dest = path.join(tmp, 'out')
    const extracted = await runCli(['extract', out, '-d', dest, '--no-passphrase'])
    expect(extracted.code, extracted.stderr).toBe(0)
    expect(await readFile(path.join(dest, 'memo.txt'), 'utf8')).toBe(memoText)
  })

  it('誤ったパスフレーズではファイルもフォルダーも作られない', async () => {
    const image = await saveImage()
    const memo = await saveText('memo.txt', '秘密')
    const passA = await saveText('passA.txt', '正しいパスフレーズ\n')
    const passB = await saveText('passB.txt', '違うパスフレーズ\n')
    const out = path.join(tmp, 'out.png')
    const embedded = await runCli(['embed', image, memo, '-o', out, '--mode', 'file', '--pass-file', passA])
    expect(embedded.code, embedded.stderr).toBe(0)

    const before = sorted(await readdir(tmp))
    const dest = path.join(tmp, 'new-folder')
    const extracted = await runCli(['extract', out, '-d', dest, '--pass-file', passB])
    expect(extracted.code).toBe(1)
    expect(extracted.stderr).toContain('取り出せません')
    expect(existsSync(dest)).toBe(false)
    expect(sorted(await readdir(tmp))).toEqual(before)
  })

  it('既存の出力ファイルを上書きせず、パスフレーズを尋ねる前に弾く', async () => {
    const image = await saveImage()
    const memo = await saveText('memo.txt', 'メモ')
    const out = path.join(tmp, 'out.png')
    await writeFile(out, '既存の内容')

    const result = await runCli(['embed', image, memo, '-o', out, '--mode', 'file'])
    expect(result.code).toBe(2)
    expect(result.stderr).toContain('既に存在')
    expect(result.stderr).not.toContain('--pass-file')
    expect(await readFile(out, 'utf8')).toBe('既存の内容')
    expect((await readdir(tmp)).filter((name) => name.startsWith('.stego-'))).toEqual([])
  })

  it('extract で同名のファイルがあれば何も書かずにエラーにする', async () => {
    const files = [
      { name: 'a.txt', data: encoder.encode('aaa') },
      { name: 'b.txt', data: encoder.encode('bbb') },
    ]
    const embedded = await embed(samplePng(160, 120), files, { passphrase: null })
    const image = await saveImage('embedded.png', embedded.image)
    const dest = path.join(tmp, 'out')
    await mkdir(dest)
    await writeFile(path.join(dest, 'b.txt'), '残す')

    const result = await runCli(['extract', image, '-d', dest, '--no-passphrase'])
    expect(result.code).toBe(2)
    expect(result.stderr).toContain('既に存在')
    expect(await readdir(dest)).toEqual(['b.txt'])
    expect(await readFile(path.join(dest, 'b.txt'), 'utf8')).toBe('残す')
  })

  it('--mode 省略は非 TTY でエラーになり、モードに合わないオプションも拒否する', async () => {
    const image = await saveImage()
    const memo = await saveText('memo.txt', 'メモ')
    const out = path.join(tmp, 'out.png')

    const missing = await runCli(['embed', image, memo, '-o', out, '--no-passphrase'])
    expect(missing.code).toBe(2)
    expect(missing.stderr).toContain('--mode')
    expect(existsSync(out)).toBe(false)

    for (const options of [['file', '--robust'], ['sns', '--strip-extras'], ['sns', '--kind=photo']]) {
      const mixed = await runCli(['embed', image, memo, '-o', out, '--no-passphrase', '--mode', ...options])
      expect(mixed.code).toBe(2)
      expect(mixed.stderr).toContain(options[1].split('=')[0])
    }

    const invalid = await runCli(['embed', image, memo, '-o', out, '--mode', 'other', '--no-passphrase'])
    expect(invalid.code).toBe(2)
    expect(existsSync(out)).toBe(false)
  })

  it('容量超過では出力も一時ファイルも残らない', async () => {
    const image = await saveImage('small.png', samplePng(100, 80))
    const big = path.join(tmp, 'big.bin')
    await writeFile(big, randomData(20_000, 7))
    const before = sorted(await readdir(tmp))
    const out = path.join(tmp, 'out.png')

    const result = await runCli(['embed', image, big, '-o', out, '--mode', 'file', '--no-passphrase'])
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('入りきりません')
    expect(existsSync(out)).toBe(false)
    expect(sorted(await readdir(tmp))).toEqual(before)
    expect(before.filter((name) => name.startsWith('.stego-'))).toEqual([])
  })

  it('破損、切り詰め、過大な寸法、展開爆弾では、ファイルもフォルダーも作らない', async () => {
    const files = [{ name: 'a.txt', data: encoder.encode('aaa') }]
    const { image: good } = await embed(samplePng(160, 120), files, { passphrase: null })
    const jpeg = await sharp(scene(400, 300, 3), { raw: { width: 400, height: 300, channels: 3 } }).jpeg().toBuffer()
    const { image: goodJpeg } = await embed(jpeg, files, { passphrase: null })
    const flipped = good.slice()
    flipped[good.length >> 1] ^= 1
    const wide = concat(good.subarray(0, 8), rawChunk('IHDR', Uint8Array.of(0, 1, 0, 0, 0, 1, 0, 0, 8, 2, 0, 0, 0)), good.subarray(33))
    const bomb = concat(good.subarray(0, 33), rawChunk('IDAT', zlibSync(new Uint8Array(30_000_000))), rawChunk('IEND', new Uint8Array(0)))
    const cases: Record<string, Uint8Array> = {
      'flipped.png': flipped,
      'cut.png': good.subarray(0, good.length - 40),
      'cut.jpg': goodJpeg.subarray(0, goodJpeg.length >> 1),
      'wide.png': wide,
      'bomb.png': bomb,
      'text.png': encoder.encode('これは画像ではない'),
      'empty.jpg': new Uint8Array(0),
    }
    for (const [name, bytes] of Object.entries(cases)) {
      const image = await saveImage(name, bytes)
      const before = sorted(await readdir(tmp))
      const result = await runCli(['extract', image, '-d', path.join(tmp, 'out'), '--no-passphrase'])
      expect(result.code, name).toBe(1)
      expect(result.stderr, name).not.toMatch(/内部エラー|\n    at /)
      expect(result.stdout, name).toBe('')
      expect(sorted(await readdir(tmp)), name).toEqual(before)
    }
  })

  it('複数ファイルの確定の途中で失敗したら、この実行で作った分だけを消す', async () => {
    const dest = path.join(tmp, 'out')
    const files = ['1', '2', '3'].map((text) => ({ name: text, data: encoder.encode(text) }))
    // 3 つ目の名前が 1 つ目と衝突し、2 つを確定した後で失敗する
    await expect(writeExtractedFiles(dest, files, ['a', 'b', 'a'])).rejects.toThrow('既に存在')
    expect(existsSync(dest)).toBe(false)

    await mkdir(dest)
    await writeFile(path.join(dest, 'other'), '残す')
    await expect(writeExtractedFiles(dest, files, ['a', 'b', 'a'])).rejects.toThrow('既に存在')
    expect(await readdir(dest)).toEqual(['other'])
  })

  it('危険な名前は保存先の外に出ず、表示には制御文字を含めない', async () => {
    const files = [
      { name: '../evil', data: encoder.encode('evil') },
      { name: 'CON', data: encoder.encode('con') },
      { name: 'a:b', data: encoder.encode('colon') },
      { name: '制御\u0007.txt', data: encoder.encode('bell') },
    ]
    const embedded = await embed(samplePng(160, 120), files, { passphrase: null })
    const image = await saveImage('embedded.png', embedded.image)
    const before = sorted(await readdir(tmp))
    const dest = path.join(tmp, 'out')

    const result = await runCli(['extract', image, '-d', dest, '--no-passphrase'])
    expect(result.code, result.stderr).toBe(0)
    const saved = sorted(await readdir(dest))
    expect(saved).toEqual(sorted(['.._evil', '_CON', 'a_b', '制御_.txt']))
    expect(await readFile(path.join(dest, '.._evil'), 'utf8')).toBe('evil')
    expect(await readFile(path.join(dest, '_CON'), 'utf8')).toBe('con')
    expect(await readFile(path.join(dest, 'a_b'), 'utf8')).toBe('colon')
    expect(await readFile(path.join(dest, '制御_.txt'), 'utf8')).toBe('bell')
    expect(existsSync(path.join(tmp, 'evil'))).toBe(false)
    expect(sorted(await readdir(tmp))).toEqual(sorted([...before, 'out']))
    expect(result.stderr).toContain('無害化')
    expect(result.stderr).not.toContain('\u0007')
    expect(result.stderr).toContain('制御.txt')
    for (const name of saved) expect(result.stdout).toContain(name)
  })

  it('不正な UTF-8、BOM 付き、大きすぎる、空のパスフレーズファイルを拒否する', async () => {
    const image = await saveImage()
    const memo = await saveText('memo.txt', 'メモ')
    const out = path.join(tmp, 'out.png')

    const invalid = path.join(tmp, 'invalid.txt')
    await writeFile(invalid, Buffer.from([0x73, 0xff, 0x0a]))
    const badUtf8 = await runCli(['embed', image, memo, '-o', out, '--mode', 'file', '--pass-file', invalid])
    expect(badUtf8.code).toBe(2)
    expect(badUtf8.stderr).toContain('UTF-8')
    expect(existsSync(out)).toBe(false)

    const bom = path.join(tmp, 'bom.txt')
    await writeFile(bom, '\uFEFFsecret\r\n', 'utf8')
    const withBom = await runCli(['embed', image, memo, '-o', out, '--mode', 'file', '--pass-file', bom])
    expect(withBom.code).toBe(2)
    expect(withBom.stderr).toContain('BOM なしの UTF-8 で保存し直して')
    expect(existsSync(out)).toBe(false)

    const large = path.join(tmp, 'large.txt')
    await writeFile(large, 'a'.repeat(4097), 'utf8')
    const tooLarge = await runCli(['embed', image, memo, '-o', out, '--mode', 'file', '--pass-file', large])
    expect(tooLarge.code).toBe(2)
    expect(tooLarge.stderr).toContain('4 KiB')

    const empty = path.join(tmp, 'empty.txt')
    await writeFile(empty, '\r\n', 'utf8')
    const noPass = await runCli(['embed', image, memo, '-o', out, '--mode', 'file', '--pass-file', empty])
    expect(noPass.code).toBe(2)
    expect(noPass.stderr).toContain('空')
    expect(existsSync(out)).toBe(false)
  })

  it('使い方の誤りは終了コード 2、--help と --version は 0 で終わる', async () => {
    const image = await saveImage()
    const memo = await saveText('memo.txt', 'メモ')

    const help = await runCli(['--help'])
    expect(help.code).toBe(0)
    expect(help.stdout).toContain('使い方')
    const version = await runCli(['--version'])
    expect(version.code).toBe(0)
    expect(version.stdout.trim()).toMatch(/^\d+\.\d+\.\d+$/)

    const unknown = await runCli([
      'embed',
      image,
      memo,
      '-o',
      path.join(tmp, 'x.png'),
      '--mode',
      'file',
      '--no-passphrase',
      '--bogus',
    ])
    expect(unknown.code).toBe(2)
    const conflict = await runCli([
      'embed',
      image,
      memo,
      '-o',
      path.join(tmp, 'x.png'),
      '--mode',
      'file',
      '--pass-file',
      memo,
      '--no-passphrase',
    ])
    expect(conflict.code).toBe(2)
    const missingOutput = await runCli(['embed', image, memo, '--mode', 'file', '--no-passphrase'])
    expect(missingOutput.code).toBe(2)
    const missingFile = await runCli(['embed', image, '-o', path.join(tmp, 'x.png'), '--mode', 'file', '--no-passphrase'])
    expect(missingFile.code).toBe(2)
    const wrongExtension = await runCli([
      'embed',
      image,
      memo,
      '-o',
      path.join(tmp, 'x.jpg'),
      '--mode',
      'file',
      '--no-passphrase',
    ])
    expect(wrongExtension.code).toBe(2)
    expect(wrongExtension.stderr).toContain('.png')
    expect(existsSync(path.join(tmp, 'x.png'))).toBe(false)
    const extractNoPass = await runCli(['extract', image])
    expect(extractNoPass.code).toBe(2)
    expect(extractNoPass.stderr).toContain('--pass-file')
    expect(extractNoPass.stderr).toContain('--no-passphrase')
  })

  it('SNS モードで埋め込み、縮小と再圧縮の後に取り出せる', async () => {
    const jpeg = await sharp(scene(1200, 800, 3), { raw: { width: 1200, height: 800, channels: 3 } }).jpeg().toBuffer()
    const image = await saveImage('photo.jpg', jpeg)
    const memo = await saveText('memo.txt', 'https://example.com/')
    const out = path.join(tmp, 'post.jpg')
    const command = ['embed', image, memo, '--mode', 'sns', '--no-passphrase', '-o']
    expect((await runCli([...command, path.join(tmp, 'post.png')])).code).toBe(2)

    const embedded = await runCli([...command, out])
    expect(embedded.code, embedded.stderr).toBe(0)
    expect(embedded.stdout).toMatch(/変更の強さ: (弱い|中くらい)/)
    expect(embedded.stdout).toMatch(/復元できた.*1080px JPEG q70/)

    const posted = path.join(tmp, 'posted.jpg')
    await sharp(out).resize(1080).jpeg({ quality: 70 }).toFile(posted)
    const dest = path.join(tmp, 'out')
    const extracted = await runCli(['extract', posted, '-d', dest, '--no-passphrase'])
    expect(extracted.code, extracted.stderr).toBe(0)
    expect(await readFile(path.join(dest, 'memo.txt'), 'utf8')).toBe('https://example.com/')
  })

  it('画像の種類を表示し、指定もできる', async () => {
    const drawing = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="900" height="600"><rect width="900" height="600" fill="#fff"/><circle cx="450" cy="300" r="200" fill="none" stroke="#000" stroke-width="8"/></svg>')
    const image = await saveImage('drawing.png', await sharp(drawing).toColourspace('b-w').png().toBuffer())
    const memo = await saveText('memo.txt', 'メモ')
    const auto = await runCli(['embed', image, memo, '-o', path.join(tmp, 'a.png'), '--mode', 'file', '--no-passphrase'])
    expect(auto.code, auto.stderr).toBe(0)
    expect(auto.stdout).toContain('画像の種類: 白黒の線画や文字\n')
    expect(auto.stderr).toContain('写真のほうが向いています')
    const chosen = await runCli(['capacity', image, '--kind', 'photo'])
    expect(chosen.stdout).toContain('画像の種類: 写真(濃淡の細かい絵を含む)(指定)')
    expect((await runCli(['capacity', image, '--kind', 'anime'])).code).toBe(2)
  })

  it('--text の文章を埋め込み、取り出すとそのまま標準出力に出す', async () => {
    const image = await saveImage()
    const out = path.join(tmp, 'out.png')
    const written = '待ち合わせは\n十時 📷'
    const embedded = await runCli(['embed', image, '--text', written, '-o', out, '--mode', 'file', '--no-passphrase'])
    expect(embedded.code, embedded.stderr).toBe(0)
    const before = sorted(await readdir(tmp))
    const extracted = await runCli(['extract', out, '-d', path.join(tmp, 'new'), '--no-passphrase'])
    expect([extracted.code, extracted.stdout]).toEqual([0, written])
    expect(sorted(await readdir(tmp))).toEqual(before)

    expect((await runCli(['capacity', image, '--text', written])).stdout).toContain('入ります')
    for (const wrong of [['--text', ''], [image, '--text', 'a'], []]) {
      expect((await runCli(['embed', image, ...wrong, '-o', path.join(tmp, 'x.png'), '--mode', 'file', '--no-passphrase'])).code).toBe(2)
    }
  })

  it('probe make と probe read で、変換後の誤り率と成否を表示する', async () => {
    const image = await saveImage('photo.png', samplePng(1000, 700))
    const out = path.join(tmp, 'probe.jpg')
    const made = await runCli(['probe', 'make', image, '-o', out])
    expect(made.code, made.stderr).toBe(0)
    const posted = path.join(tmp, 'posted.webp')
    await sharp(out).resize(900).webp({ quality: 80 }).toFile(posted)
    const read = await runCli(['probe', 'read', posted])
    expect(read.code, read.stderr).toBe(0)
    expect(read.stdout).toContain('WebP 900×630')
    expect(read.stdout).toContain('復元できました')
    const other = await runCli(['probe', 'read', image])
    expect(other.code).toBe(1)
    expect(other.stdout).toContain('検出できませんでした')
  })

  it('capacity は最大と目安を表示し、ファイルが入るかを判定する', async () => {
    const image = await saveImage()
    const small = await saveText('small.txt', 'a'.repeat(200))
    const ok = await runCli(['capacity', image, small, '--strip-metadata'])
    expect(ok.code, ok.stderr).toBe(0)
    expect(ok.stdout).toContain('ファイルモード: 最大')
    expect(ok.stdout).toContain('目立ちにくい目安:')
    expect(ok.stdout).toContain('SNS モード')
    expect(ok.stdout).toContain('入ります')

    const big = path.join(tmp, 'big.bin')
    await writeFile(big, randomData(20_000, 3))
    const ng = await runCli(['capacity', image, big])
    expect(ng.code).toBe(1)
    expect(ng.stdout).toContain('入りません')
  })

  it('--override で入る量が増え、取り出しは指定なしでできる', async () => {
    const image = await saveImage()
    const normal = await runCli(['capacity', image])
    const overridden = await runCli(['capacity', image, '--override'])
    expect(normal.code, normal.stderr).toBe(0)
    expect(overridden.code, overridden.stderr).toBe(0)
    const maxBytes = (stdout: string) => {
      const match = /ファイルモード: 最大 ([\d,]+) バイト/.exec(stdout)
      return Number(match?.[1].replaceAll(',', ''))
    }
    expect(maxBytes(overridden.stdout)).toBeGreaterThan(maxBytes(normal.stdout) * 5)
    expect(overridden.stdout).not.toContain('目立ちにくい目安')

    const data = randomData(20_000, 7)
    const big = path.join(tmp, 'big.bin')
    await writeFile(big, data)
    const out = path.join(tmp, 'out.png')
    const embedded = await runCli([
      'embed',
      image,
      big,
      '-o',
      out,
      '--mode',
      'file',
      '--override',
      '--no-passphrase',
    ])
    expect(embedded.code, embedded.stderr).toBe(0)
    const dest = path.join(tmp, 'dest')
    const extracted = await runCli(['extract', out, '-d', dest, '--no-passphrase'])
    expect(extracted.code, extracted.stderr).toBe(0)
    expect(await readFile(path.join(dest, 'big.bin'))).toEqual(Buffer.from(data))

    const probe = await runCli(['probe', 'make', image, '-o', path.join(tmp, 'probe.jpg'), '--override'])
    expect(probe.code).toBe(2)
  })
})
