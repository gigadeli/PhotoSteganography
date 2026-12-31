import { useMemo, useRef, useState, type Ref } from 'react'
import { Download, MessageLine, Notes, PhotoCaption, readSecret, Row, SecretRow, Slip, SubmitButtons, Workspace, type Secret } from '@/components/form-parts'
import { PhotoPlate } from '@/components/photo-plate'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { usePreview } from '@/hooks/use-preview'
import { useTask } from '@/hooks/use-task'
import { bytes } from '@/lib/messages'
import type { Content, StegoFile } from '../../core/container.ts'
import { safeFileNames } from '../../core/filename.ts'
import { Client, RequestError } from '../client.ts'

export function ExtractPanel() {
  const [client] = useState(() => new Client())
  const task = useTask('取り出しています')
  const [photo, setPhoto] = useState<File | null>(null)
  const preview = usePreview(photo)
  const [secret, setSecret] = useState<Secret>({ lock: 'passphrase', passphrase: '' })
  const [content, setContent] = useState<Content | null>(null)
  const passphraseRef = useRef<HTMLInputElement>(null)

  function submit(): void {
    setContent(null)
    void task.run(
      () => {
        if (photo === null) throw new RequestError('input', '写真を選んでください')
        return { image: photo, passphrase: readSecret(secret, passphraseRef.current) }
      },
      async (request) => {
        try {
          setContent(await client.request('extract', request))
        } catch (error) {
          if (!(error instanceof RequestError) || error.code !== 'no-data') throw error
          throw new RequestError('no-data', `${error.message}。SNS の写真なら、元の大きさで保存し直してみてください`)
        }
      },
    )
  }

  return (
    <Workspace
      id="panel-extract"
      onSubmit={(event) => {
        event.preventDefault()
        submit()
      }}
    >
      <PhotoPlate
        id="extract"
        label="受け取った写真を選ぶ"
        accept="image/png,image/jpeg,image/webp,image/avif"
        disabled={task.busy}
        preview={preview}
        onPhoto={(chosen) => {
          setContent(null)
          setPhoto(chosen)
          task.clearMessage()
        }}
      />

      <Slip
        busy={task.busy}
        rows={
          <>
            <Row id="extract-photo-label" label="写真">
              <PhotoCaption id="extract-caption" photo={photo} size={preview.size} />
            </Row>
            <SecretRow
              id="extract"
              options={{ passphrase: 'あり', public: 'なし' }}
              secret={secret}
              onChange={(changed) => {
                setContent(null)
                setSecret(changed)
              }}
              inputRef={passphraseRef}
            />
          </>
        }
      >
        <MessageLine id="extract-message" message={task.message} />
        {content === null ? (
          <SubmitButtons id="extract" busy={task.busy} submitRef={task.submitRef} cancelRef={task.cancelRef} onCancel={() => client.cancel()}>
            取り出す
          </SubmitButtons>
        ) : (
          <ExtractResult ref={task.resultRef} content={content} />
        )}
      </Slip>
    </Workspace>
  )
}

function ExtractResult({ ref, content }: { ref: Ref<HTMLElement>; content: Content }) {
  return (
    <section id="extract-result" ref={ref} tabIndex={-1} aria-label="結果" className="grid min-w-0 gap-3.5 wrap-anywhere outline-none">
      {typeof content === 'string' ? <ExtractedText text={content} /> : <ExtractedFiles files={content} />}
    </section>
  )
}

/** これより長い文章は、画面に出さずに保存だけできるようにする */
const MAX_SHOWN = 200_000

function ExtractedText({ text }: { text: string }) {
  const [copied, setCopied] = useState<boolean | null>(null)
  const letterRef = useRef<HTMLTextAreaElement>(null)
  const data = useMemo(() => new TextEncoder().encode(text), [text])
  const save = (
    <Download name="文章.txt" data={data} variant="link">
      ファイルに保存
    </Download>
  )
  if (text.length > MAX_SHOWN) {
    return (
      <>
        <h2 className="font-semibold">長い文章を取り出しました</h2>
        {save}
      </>
    )
  }

  async function copy(): Promise<void> {
    const succeeded = await navigator.clipboard.writeText(text).then(() => true, () => false)
    setCopied(succeeded)
    if (!succeeded) letterRef.current?.select()
  }
  return (
    <>
      <h2 className="font-semibold">取り出しました</h2>
      <Textarea ref={letterRef} readOnly aria-label="取り出した文章" value={text} />
      <div className="flex items-center gap-5">
        <Button id="extract-copy" type="button" size="lg" className="flex-1" onClick={() => void copy()}>
          {copied === true ? 'コピーしました' : 'コピー'}
        </Button>
        {save}
      </div>
      {copied === false && <p className="text-sm text-destructive">コピーできません。選択した文章を手動でコピーしてください</p>}
    </>
  )
}

function ExtractedFiles({ files }: { files: StegoFile[] }) {
  const names = useMemo(() => safeFileNames(files.map((file) => file.name)), [files])
  const isRenamed = files.some((file, i) => file.name !== names[i])
  return (
    <>
      <h2 className="font-semibold">取り出しました</h2>
      <ul id="extract-list">
        {files.map(({ data }, i) => (
          <li key={names[i]} className="flex items-baseline gap-3">
            <span className="min-w-0 flex-1">{names[i]}</span>
            <span className="text-sm tabular-nums">{bytes(data.length)}</span>
            <Download name={names[i]} data={data} variant="link" aria-label={`${names[i]} を保存`}>
              保存
            </Download>
          </li>
        ))}
      </ul>
      <Notes notes={['心当たりのないファイルは開かないでください', ...(isRenamed ? ['使えない文字や重複のある名前は、付け直しました'] : [])]} />
    </>
  )
}
