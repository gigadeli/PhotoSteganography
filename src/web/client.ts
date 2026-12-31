import type { StegoErrorCode } from '../core/errors.ts'
import type { Method, Reply, Requests, Responses } from './protocol.ts'
// 別ファイルから読み込む Worker にはページの CSP が及ばない。blob: から作る Worker は CSP を受け継ぐ
import ComputeWorker from './worker.ts?worker&inline'

export class RequestError extends Error {
  readonly code: StegoErrorCode | 'unknown'

  constructor(code: StegoErrorCode | 'unknown', message: string) {
    super(message)
    this.code = code
  }
}

/** 新しい依頼や中止で、結果が不要になった */
export class CancelledError extends Error {}

/**
 * 重い計算を Worker に任せる。一度に 1 つだけ実行し、
 * 次の依頼や中止があれば、実行中の Worker ごと捨てる。
 */
export class Client {
  #worker: Worker | null = null
  #abandon: (() => void) | null = null

  request<M extends Method>(method: M, request: Requests[M]): Promise<Responses[M]> {
    this.cancel()
    const worker = (this.#worker ??= new ComputeWorker())
    return new Promise((resolve, reject) => {
      this.#abandon = () => {
        worker.terminate()
        this.#worker = null
        reject(new CancelledError())
      }
      worker.onmessage = ({ data }: MessageEvent<Reply>) => {
        this.#abandon = null
        if (data.ok) resolve(data.value as Responses[M])
        else reject(new RequestError(data.code, data.message))
      }
      worker.onerror = (event) => {
        this.#abandon = null
        this.#worker = null
        worker.terminate()
        reject(new RequestError('unknown', event.message || '計算用の Worker が止まりました(メモリ不足の可能性があります)'))
      }
      worker.postMessage({ method, request })
    })
  }

  cancel(): void {
    this.#abandon?.()
    this.#abandon = null
  }
}
