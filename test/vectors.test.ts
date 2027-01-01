import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { sharpCodec } from '../src/cli/sharp-codec.ts'
import { extract } from '../src/core/stego.ts'
import { describeFile, describeFiles, describeOverride, describeSns } from './vectors.ts'

interface Expected {
  files: { name: string; size: number; sha256: string }[]
}

const root = path.join(import.meta.dirname, '..')
const folder = path.join(root, 'test/vectors')
const { file, sns, override } = JSON.parse(readFileSync(path.join(folder, 'vectors.json'), 'utf8'))
const load = (name: string) => new Uint8Array(readFileSync(path.join(folder, name)))
const python = ['.venv/Scripts/python.exe', '.venv/bin/python'].map((p) => path.join(root, p)).find(existsSync)

describe('固定テストベクトル', () => {
  it('必要な種類のベクトルがそろっている', () => {
    const names = (list: { image: string }[]) => list.map((vector) => vector.image)
    expect(names(file)).toEqual(['file-rgb.png', 'file-rgba.png', 'file-segments.png', 'file-420.jpg', 'file-text.png'])
    expect(names(sns)).toEqual(['sns-128.jpg', 'sns-256.jpg', 'sns-96.jpg', 'sns-model.jpg'])
    expect(names(override)).toEqual(['override.png', 'override.jpg', 'override-small.png', 'override-model.png', 'override-sns.jpg'])
    expect(file.find((v: { image: string }) => v.image === 'file-segments.png').segments).toHaveLength(2)
  })

  it.each(file as { image: string; passphrase: string | null }[])('$image', async ({ image, passphrase, ...expected }) => {
    expect(await describeFile(load(image), passphrase)).toEqual(expected)
    expect(await describeFiles(await extract(load(image), { passphrase }))).toEqual((expected as unknown as Expected).files)
  })

  it.each(sns as { image: string; passphrase: string | null }[])('$image', async ({ image, passphrase, ...expected }) => {
    expect(await describeSns(load(image), passphrase, sharpCodec)).toEqual(expected)
    const files = await extract(load(image), { passphrase, codec: sharpCodec })
    expect(await describeFiles(files)).toEqual((expected as unknown as Expected).files)
  })

  it.each(override as { image: string; passphrase: string | null; files: object }[])('$image', async ({ image, passphrase, files }) => {
    expect(await describeOverride(load(image), passphrase, sharpCodec)).toEqual({ files })
  })

  it.skipIf(python === undefined)('仕様だけから書いた Python の抽出器とも一致する', () => {
    execFileSync(python!, [path.join(root, 'tools/check_vectors.py')], { encoding: 'utf8' })
  })
})
