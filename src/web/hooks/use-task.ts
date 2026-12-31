import { useEffect, useRef, useState } from 'react'
import { NO_MESSAGE, type Message } from '@/components/form-parts'
import { errorText } from '@/lib/messages'
import { CancelledError } from '../client.ts'

/**
 * 「埋め込む」「取り出す」の実行。結果かエラーを出し終えるまで、中止以外の操作を受け付けない。
 *
 * 始めたら中止ボタンに、終わったら結果か実行ボタンに、フォーカスを移す。
 */
export function useTask(progress: string) {
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<Message>(NO_MESSAGE)
  const submitRef = useRef<HTMLButtonElement>(null)
  const cancelRef = useRef<HTMLButtonElement>(null)
  const resultRef = useRef<HTMLElement>(null)
  const wasBusy = useRef(false)

  useEffect(() => {
    if (busy) cancelRef.current?.focus()
    else if (wasBusy.current) (resultRef.current ?? submitRef.current)?.focus()
    wasBusy.current = busy
  }, [busy])

  /** `prepare` は入力を確かめるところまで、`work` はその後の処理。処理を終えたら true */
  async function run<T>(prepare: () => T, work: (request: T) => Promise<void>, onFailure = () => {}): Promise<void> {
    if (busy) return
    let request: T
    try {
      request = prepare()
    } catch (error) {
      setMessage({ text: errorText(error), isError: true })
      return
    }
    setBusy(true)
    setMessage({ text: progress, isError: false })
    try {
      await work(request)
      setMessage(NO_MESSAGE)
    } catch (error) {
      setMessage(error instanceof CancelledError ? { text: '中止しました', isError: false } : { text: errorText(error), isError: true })
      onFailure()
    } finally {
      setBusy(false)
    }
  }

  return { busy, message, clearMessage: () => setMessage(NO_MESSAGE), run, submitRef, cancelRef, resultRef }
}
