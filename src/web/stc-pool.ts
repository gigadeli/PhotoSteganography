import type { StcRunner } from '../core/stc.ts'
import StcWorker from './stc-worker.ts?worker&inline'

const MAX_WORKERS = 6

/** STC のセグメントを、入れ子の Worker で並列に計算する。使い終わったら close する */
export class WebStcPool implements StcRunner {
  readonly concurrency = Math.min(MAX_WORKERS, Math.max(1, (navigator.hardwareConcurrency || 2) - 1))
  readonly #idle: Worker[] = []
  readonly #all: Worker[] = []
  readonly #pending = new Set<(reason: Error) => void>()

  async run(parity: Uint8Array, cost: Float32Array, message: Uint8Array): Promise<Uint8Array> {
    // 呼び出し側は concurrency を超えて同時に呼ばないので、足りなければ作るだけでよい
    const worker = this.#idle.pop() ?? this.#start()
    const change = await new Promise<Uint8Array>((resolve, reject) => {
      const fail = (reason: Error) => {
        this.#pending.delete(fail)
        reject(reason)
      }
      this.#pending.add(fail)
      worker.onmessage = ({ data }) => {
        this.#pending.delete(fail)
        resolve(data)
      }
      worker.onerror = (event) => fail(new Error(event.message || 'Worker を起動できません'))
      worker.onmessageerror = () => fail(new Error('Worker の結果を受け取れません'))
      worker.postMessage({ parity, cost, message })
    })
    this.#idle.push(worker)
    return change
  }

  close(): void {
    for (const worker of this.#all) worker.terminate()
    for (const fail of this.#pending) fail(new Error('STC の計算は終了しています'))
  }

  #start(): Worker {
    const worker = new StcWorker()
    this.#all.push(worker)
    return worker
  }
}
