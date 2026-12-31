import { availableParallelism } from 'node:os'
import { Worker } from 'node:worker_threads'
import type { StcRunner } from '../core/stc.ts'

/** 1 セグメントの計算に約 20 MB 使うので、コア数が多くても増やしすぎない */
const MAX_WORKERS = 8

/** STC のセグメントを worker_threads で並列に計算する。使い終わったら close する */
export class NodeStcPool implements StcRunner {
  readonly concurrency = Math.min(MAX_WORKERS, Math.max(1, availableParallelism() - 1))
  #idle: Worker[] = []
  /** まだ終了していない Worker */
  readonly #all = new Set<Worker>()
  #closed = false

  async run(parity: Uint8Array, cost: Float32Array, message: Uint8Array): Promise<Uint8Array> {
    if (this.#closed) throw new Error('STC の計算は終了しています')
    // 呼び出し側は concurrency を超えて同時に呼ばないので、足りなければ作るだけでよい
    const worker = this.#idle.pop() ?? this.#start()
    const change = await new Promise<Uint8Array>((resolve, reject) => {
      const settle = () => {
        worker.off('message', onMessage)
        worker.off('error', onError)
        worker.off('messageerror', onError)
        worker.off('exit', onExit)
      }
      const onMessage = (value: Uint8Array) => {
        settle()
        resolve(value)
      }
      const onError = (error: unknown) => {
        settle()
        reject(error)
      }
      // 結果を返さずに終わった場合も、必ず失敗として知らせる
      const onExit = () => onError(new Error('計算用の Worker が途中で終了しました'))
      worker.on('message', onMessage)
      worker.on('error', onError)
      worker.on('messageerror', onError)
      worker.on('exit', onExit)
      worker.postMessage({ parity, cost, message })
    })
    if (this.#all.has(worker)) this.#idle.push(worker)
    return change
  }

  async close(): Promise<void> {
    this.#closed = true
    await Promise.all([...this.#all].map((worker) => worker.terminate()))
  }

  #start(): Worker {
    const worker = new Worker(new URL('./stc-worker.ts', import.meta.url))
    this.#all.add(worker)
    // 待機中に終了したものを、次の計算に使わない
    worker.on('exit', () => {
      this.#all.delete(worker)
      this.#idle = this.#idle.filter((other) => other !== worker)
    })
    // 待機中のエラーでプロセス全体を止めない。計算中のエラーは run が受け取る
    worker.on('error', () => {})
    return worker
  }
}
