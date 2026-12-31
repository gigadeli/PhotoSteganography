/** browser-core.test.ts がブラウザの中で呼ぶ関数。Vite の開発サーバーから読み込む */
import { demodulate, openCandidates } from '../src/core/sns/sns-mode.ts'
import { embedSns } from '../src/core/stego.ts'
import { browserCodec } from '../src/web/browser-codec.ts'
import { describeFile, describeSns } from './vectors.ts'

const decode = (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0))

function encode(bytes: Uint8Array): string {
  let text = ''
  for (const byte of bytes) text += String.fromCharCode(byte)
  return btoa(text)
}

/** 引数と結果のバイト列は Base64 で受け渡す */
const functions = {
  describe: (kind: 'file' | 'sns', image: string, passphrase: string | null): Promise<object> =>
    kind === 'file' ? describeFile(decode(image), passphrase) : describeSns(decode(image), passphrase, browserCodec),

  async embed(image: string, secret: string): Promise<string> {
    const files = [{ name: 'a', data: decode(secret) }]
    return encode((await embedSns(decode(image), files, { passphrase: null, codec: browserCodec })).image)
  },

  async extract(image: string): Promise<string> {
    // 確からしさの低い順に試しても、結果は変わらない
    const candidates = demodulate(await browserCodec.decode(decode(image))).reverse()
    return encode((await openCandidates(candidates, null))[0].data)
  },
}

export type PageFunctions = typeof functions

Object.assign(window, { stegoTest: functions })
