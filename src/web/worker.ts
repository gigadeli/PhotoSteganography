import { MAX_INPUT_BYTES } from '../core/cover.ts'
import {
  capacity,
  capacitySns,
  embed,
  embedSns,
  extract,
  identify,
  StegoError,
  storedSize,
  type StegoFile,
} from '../core/stego.ts'
import { browserCodec } from './browser-codec.ts'
import type { CapacityReport, EmbedReport, Method, Reply, Requests, Responses } from './protocol.ts'
import { WebStcPool } from './stc-pool.ts'

const MAX_FILES_BYTES = 256 * 1024 ** 2

async function readImage(file: File): Promise<Uint8Array> {
  if (file.size > MAX_INPUT_BYTES) throw new StegoError('limit', '画像ファイルが大きすぎます')
  return new Uint8Array(await file.arrayBuffer())
}

async function readFiles(files: File[]): Promise<StegoFile[]> {
  if (files.reduce((sum, file) => sum + file.size, 0) > MAX_FILES_BYTES) {
    throw new StegoError('limit', '入れるファイルの合計が 256 MiB を超えています')
  }
  return Promise.all(files.map(async (file) => ({ name: file.name, data: new Uint8Array(await file.arrayBuffer()) })))
}

async function measureCapacity({ image, files, mode, settings }: Requests['capacity']): Promise<CapacityReport> {
  const bytes = await readImage(image)
  const stored = files.length === 0 ? null : storedSize(await readFiles(files))
  if (mode === 'file') {
    const { notices: _, ...limits } = capacity(bytes, settings)
    const kind = settings.kind ?? (await identify(bytes, browserCodec))
    return { ...limits, stored, kind }
  }
  return { ...(await capacitySns(bytes, { ...settings, codec: browserCodec })), stored, kind: null }
}

async function embedFiles(request: Requests['embed']): Promise<EmbedReport> {
  const { mode, settings, passphrase } = request
  const image = await readImage(request.image)
  const content = typeof request.content === 'string' ? request.content : await readFiles(request.content)
  if (mode === 'file') {
    const kind = settings.kind ?? (await identify(image, browserCodec))
    const stc = new WebStcPool()
    try {
      return { ...(await embed(image, content, { ...settings, kind, passphrase, stc })), simulation: [], kind }
    } finally {
      stc.close()
    }
  }
  const { simulation, ...output } = await embedSns(image, content, { ...settings, passphrase, codec: browserCodec })
  return { ...output, simulation: simulation.map(({ name, result }) => ({ name, recovered: result?.recovered ?? null })), kind: null }
}

const handlers: { [M in Method]: (request: Requests[M]) => Promise<Responses[M]> } = {
  measure: async ({ text }) => storedSize(text),
  capacity: measureCapacity,
  embed: embedFiles,
  extract: async ({ image, passphrase }) => extract(await readImage(image), { passphrase, codec: browserCodec }),
}

self.onmessage = async ({ data }: MessageEvent<{ method: Method; request: Requests[Method] }>) => {
  let reply: Reply
  try {
    reply = { ok: true, value: await handlers[data.method](data.request as never) }
  } catch (error) {
    reply =
      error instanceof StegoError
        ? { ok: false, code: error.code, message: error.message }
        : { ok: false, code: 'unknown', message: error instanceof Error ? error.message : String(error) }
  }
  self.postMessage(reply)
}
