/** ファイルシステムの障害を注入して、出力の後始末を確かめる */
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { writeExtractedFiles, writeOutputFile } from '../src/cli/files.ts'

const broken = vi.hoisted(() => ({ link: false, stat: false, write: false, lstat: '' }))
const fail = (code: string) => Object.assign(new Error(code), { code })

vi.mock('node:fs/promises', async (load) => {
  const real = await load<typeof fs>()
  return {
    ...real,
    link: (...args: Parameters<typeof real.link>) => (broken.link ? Promise.reject(fail('ENOTSUP')) : real.link(...args)),
    lstat: (target: string, options: object) =>
      broken.lstat !== '' && String(target).endsWith(broken.lstat) ? Promise.reject(fail('EIO')) : real.lstat(target, options as never),
    open: async (target: string, flags: string) => {
      const handle = await real.open(target, flags)
      // 一時ファイルには障害を起こさない
      if (path.basename(target).startsWith('.stego-')) return handle
      return new Proxy(handle, {
        get(file, name) {
          if (name === 'stat' && broken.stat) return () => Promise.reject(fail('EIO'))
          if (name === 'writeFile' && broken.write) {
            return async (data: Uint8Array) => {
              await file.write(data.subarray(0, 1))
              // 後始末の確認も失敗させる
              broken.lstat = path.basename(target)
              throw fail('ENOSPC')
            }
          }
          const value = file[name as keyof typeof file]
          return typeof value === 'function' ? (value as () => unknown).bind(file) : value
        },
      })
    },
  }
})

let folder: string
beforeEach(() => {
  folder = mkdtempSync(path.join(tmpdir(), 'stego-files-'))
  Object.assign(broken, { link: false, stat: false, write: false, lstat: '' })
})
afterEach(() => rmSync(folder, { recursive: true, force: true }))

const data = Uint8Array.of(1, 2, 3)
const file = (name: string) => ({ name, data })

it('ハードリンクが使えなくても保存でき、一時ファイルを残さない', async () => {
  broken.link = true
  await writeExtractedFiles(folder, [file('a'), file('b')], ['a', 'b'])
  expect(readdirSync(folder).sort()).toEqual(['a', 'b'])
})

it('書き込みの途中で失敗したら、作りかけのファイルを消す', async () => {
  Object.assign(broken, { link: true, write: true })
  const attempt = writeOutputFile(path.join(folder, 'a'), data)
  // 消せない場合は、残っているファイルを知らせる
  await expect(attempt).rejects.toThrow(/ENOSPC.*残っています: .*a$/)
  expect(readdirSync(folder)).toEqual(['a'])
})

it('作ったファイルの実体を確かめられないときは、消さずに知らせる', async () => {
  Object.assign(broken, { link: true, stat: true })
  await expect(writeOutputFile(path.join(folder, 'a'), data)).rejects.toThrow('空のファイルが残っている可能性')
  expect(existsSync(path.join(folder, 'a'))).toBe(true)
})
