import { ChevronRightIcon } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { EmbedResult } from '@/components/embed-result'
import { FileDrop } from '@/components/file-drop'
import { Check, Choices, Hint, MessageLine, PhotoCaption, readSecret, Row, SecretRow, Slip, SubmitButtons, Workspace, type Secret } from '@/components/form-parts'
import { PhotoPlate } from '@/components/photo-plate'
import { Button, buttonVariants } from '@/components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select'
import { Progress } from '@/components/ui/progress'
import { Textarea } from '@/components/ui/textarea'
import { usePreview } from '@/hooks/use-preview'
import { useTask } from '@/hooks/use-task'
import { bytes, describeFiles, describeText, errorText, KIND_NAMES } from '@/lib/messages'
import type { ImageKind } from '../../core/stego.ts'
import { CancelledError, Client, RequestError } from '../client.ts'
import type { CapacityReport, EmbedReport, ImageSettings, Mode, Requests } from '../protocol.ts'

const DEFAULT_OPTIONS = {
  override: false,
  kind: '' as ImageKind | '',
  stripMetadata: false,
  stripExtras: false,
  discardProvenance: false,
  robust: false,
  /** 数字の欄に書かれたまま。空なら縮小しない */
  maxEdge: '',
  usesBackground: false,
  background: '#ffffff',
}

type Options = typeof DEFAULT_OPTIONS

/** 選んだ渡し方に関係する設定だけを読む */
function readSettings(mode: Mode, options: Options): ImageSettings {
  if (mode === 'file') {
    const { override, kind, stripExtras, stripMetadata, discardProvenance } = options
    return { override, kind: kind || undefined, stripExtras, stripMetadata, discardProvenance }
  }
  const edge = options.maxEdge === '' ? undefined : Number(options.maxEdge)
  if (edge !== undefined && !(Number.isInteger(edge) && edge >= 512 && edge <= 20000)) {
    throw new RequestError('input', '512 から 20000 までの整数にしてください')
  }
  const color = parseInt(options.background.slice(1), 16)
  return {
    override: options.override,
    robust: options.robust,
    maxEdge: edge,
    background: options.usesBackground ? [color >> 16, (color >> 8) & 255, color & 255] : undefined,
  }
}

/** 文章の長さと、圧縮した後のサイズ。書くたびに変わるので、計算が終わるまでの変更は 1 回にまとめる */
function useTextSize(text: string): { length: number; stored: number } | null {
  const [client] = useState(() => new Client())
  const [size, setSize] = useState<{ length: number; stored: number } | null>(null)
  const latest = useRef(text)
  const running = useRef(false)
  useEffect(() => {
    latest.current = text
    if (running.current) return
    running.current = true
    const measure = async (target: string) => {
      if (target === '') return null
      try {
        return { length: target.length, stored: await client.request('measure', { text: target.toWellFormed() }) }
      } catch {
        return null
      }
    }
    const run = async () => {
      let done: string | null = null
      while (done !== latest.current) {
        done = latest.current
        setSize(await measure(done))
      }
      running.current = false
    }
    void run()
  }, [client, text])
  return text === '' ? null : size
}

export function EmbedPanel() {
  const [client] = useState(() => new Client())
  const task = useTask('埋め込んでいます。大きな写真では数十秒かかります')
  const [photo, setPhoto] = useState<File | null>(null)
  const preview = usePreview(photo)
  const [mode, setMode] = useState<Mode | null>(null)
  const [content, setContent] = useState<'text' | 'files'>('text')
  const [text, setText] = useState('')
  const [files, setFiles] = useState<File[]>([])
  const [secret, setSecret] = useState<Secret>({ lock: 'passphrase', passphrase: '' })
  const [options, setOptions] = useState(DEFAULT_OPTIONS)
  const [result, setResult] = useState<{ request: Requests['embed']; report: EmbedReport } | null>(null)
  const [limits, setLimits] = useState<CapacityReport | null>(null)
  const [problem, setProblem] = useState('')
  const [edgeError, setEdgeError] = useState('')
  /** 失敗や中止の後に、入る量を調べ直すためのもの */
  const [attempt, setAttempt] = useState(0)
  const textRef = useRef<HTMLTextAreaElement>(null)
  const passphraseRef = useRef<HTMLInputElement>(null)
  const addFilesRef = useRef<HTMLInputElement>(null)

  /** 入力を変えたら、変える前の結果は保存できないようにする */
  const editing =
    <T,>(set: (value: T) => void) =>
    (value: T) => {
      setResult(null)
      set(value)
    }
  const setOption = <K extends keyof Options>(key: K) => editing((value: Options[K]) => setOptions((all) => ({ ...all, [key]: value })))

  // 写真、渡し方、ファイル、設定のどれかが変わるたびに、入る量を調べ直す。文章は別に数えるので含めない
  const measured = content === 'files' ? files : null
  useEffect(() => {
    setLimits(null)
    setProblem('')
    setEdgeError('')
    if (photo === null || mode === null) return
    let settings: ImageSettings
    try {
      settings = readSettings(mode, options)
    } catch (error) {
      setEdgeError(errorText(error))
      return
    }
    let isCurrent = true
    client.request('capacity', { image: photo, files: measured ?? [], mode, settings }).then(
      (report) => isCurrent && setLimits(report),
      (error: unknown) => {
        if (isCurrent && !(error instanceof CancelledError)) setProblem(errorText(error))
      },
    )
    return () => {
      isCurrent = false
      client.cancel()
    }
  }, [client, photo, mode, measured, options, attempt])

  const textSize = useTextSize(text)
  const stored = content === 'text' ? (textSize?.stored ?? null) : (limits?.stored ?? null)
  const amount = limits === null ? null : content === 'text' ? describeText(textSize?.length ?? 0, stored, limits) : describeFiles(stored, limits)

  function prepare(): Requests['embed'] {
    if (photo === null) throw new RequestError('input', '写真を選んでください')
    if (mode === null) throw new RequestError('input', '渡し方を選んでください')
    if (content === 'text' && text === '') {
      textRef.current?.focus()
      throw new RequestError('input', '文章を入力してください')
    }
    if (content === 'files' && files.length === 0) throw new RequestError('input', 'ファイルを追加してください')
    return {
      image: photo,
      content: content === 'text' ? text.toWellFormed() : files,
      mode,
      settings: readSettings(mode, options),
      passphrase: readSecret(secret, passphraseRef.current),
    }
  }

  function submit(): void {
    setResult(null)
    void task.run(
      prepare,
      async (request) => {
        const report = await client.request('embed', request)
        const { capacity, recommended, stored, kind } = report
        setLimits((last) => ({ capacity, recommended, overrideCapacity: Math.max(capacity, last?.overrideCapacity ?? 0), stored, kind }))
        setProblem('')
        setResult({ request, report })
      },
      () => setAttempt((count) => count + 1),
    )
  }

  return (
    <Workspace
      id="panel-embed"
      onSubmit={(event) => {
        event.preventDefault()
        submit()
      }}
    >
      <PhotoPlate
        id="embed"
        label="写真を選ぶ"
        hint="PNG か JPEG。外部には送信しません"
        accept="image/png,image/jpeg"
        disabled={task.busy}
        preview={preview}
        onPhoto={editing((chosen) => {
          setPhoto(chosen)
          task.clearMessage()
        })}
        output={result?.report.image}
      />

      <Slip
        busy={task.busy}
        rows={
          <>
            <Row id="photo-label" label="写真">
              <PhotoCaption id="embed-caption" photo={photo} size={preview.size} problem={problem} />
            </Row>

            <Row id="mode-label" label="渡し方">
              <Choices id="mode" labelledBy="mode-label" value={mode} options={{ file: 'ファイルで送る', sns: 'SNS に投稿' }} onChange={editing(setMode)} />
              {mode === 'file' && <Hint>縮小や再圧縮をされると、中身は消えます</Hint>}
              {mode === 'sns' && !options.override && <Hint>入るのは短い文章だけです</Hint>}
              <div>
                <Check id="override" checked={options.override} onChange={setOption('override')}>
                  オーバーライド
                </Check>
                {options.override && <p className="pl-6.5 text-sm">画質を落として、入る量を増やします</p>}
              </div>
            </Row>

            <Row id="content-label" label="入れるもの">
              <Choices id="content" labelledBy="content-label" value={content} options={{ text: '文章', files: 'ファイル' }} onChange={editing(setContent)} />
              {content === 'text' ? (
                <Textarea
                  id="embed-text"
                  ref={textRef}
                  aria-label="入れる文章"
                  aria-describedby="embed-capacity"
                  value={text}
                  onChange={(event) => editing(setText)(event.target.value)}
                />
              ) : (
                <div id="embed-enclosure" className="grid gap-2.5">
                  {files.length > 0 && (
                    <ul id="embed-list">
                      {files.map((file, index) => (
                        <li key={index} className="flex items-baseline gap-3">
                          <span className="min-w-0 flex-1 wrap-anywhere">{file.name}</span>
                          <span className="text-sm tabular-nums">{bytes(file.size)}</span>
                          <Button
                            type="button"
                            variant="link"
                            size="link"
                            aria-label={`${file.name} を外す`}
                            onClick={() => {
                              editing(setFiles)(files.filter((_, i) => i !== index))
                              addFilesRef.current?.focus()
                            }}
                          >
                            外す
                          </Button>
                        </li>
                      ))}
                    </ul>
                  )}
                  <FileDrop
                    id="embed-files"
                    ref={addFilesRef}
                    multiple
                    aria-label="入れるファイル"
                    aria-describedby="embed-capacity"
                    disabled={task.busy}
                    onFiles={(added) => editing(setFiles)([...files, ...added])}
                    className={buttonVariants({ variant: 'outline', className: 'justify-self-start' })}
                    overClassName="bg-accent"
                  >
                    ファイルを追加
                  </FileDrop>
                </div>
              )}
              {amount !== null && stored !== null && (
                <Progress
                  id="embed-usage"
                  aria-label="使う量"
                  value={Math.min(100, Math.max(1, (stored / Math.max(1, limits!.capacity)) * 100))}
                  className={amount.tooMuch ? '*:data-[slot=progress-indicator]:bg-destructive' : undefined}
                />
              )}
              <div id="embed-capacity" aria-live="polite" className="text-sm tabular-nums empty:hidden">
                {amount?.lines.map((line) => (
                  <p key={line} className={amount.tooMuch ? 'text-destructive' : undefined}>
                    {line}
                  </p>
                ))}
                {amount?.tooMuch && !options.override && stored! <= limits!.overrideCapacity && <p>「オーバーライド」なら入ります</p>}
              </div>
            </Row>

            <SecretRow
              id="embed"
              options={{ passphrase: '付ける', public: '付けない' }}
              secret={secret}
              onChange={editing(setSecret)}
              inputRef={passphraseRef}
              publicHint="誰でも取り出せます"
            />

            <Collapsible>
              <CollapsibleTrigger asChild>
                <Button id="embed-details" type="button" variant="ghost" className="group h-11 w-full justify-start rounded-none font-normal text-primary has-[>svg]:px-4 lg:has-[>svg]:px-6">
                  <ChevronRightIcon className="transition-transform group-data-[state=open]:rotate-90" />
                  詳細設定
                </Button>
              </CollapsibleTrigger>
              <CollapsibleContent className="grid gap-3 px-4 pt-1 pb-5 text-sm lg:px-6">
                {mode === 'sns' ? (
                  <SnsOptions options={options} setOption={setOption} edgeError={edgeError} />
                ) : (
                  <FileOptions options={options} setOption={setOption} detected={limits?.kind ?? null} />
                )}
              </CollapsibleContent>
            </Collapsible>
          </>
        }
      >
        <MessageLine id="embed-message" message={task.message} />
        {result === null ? (
          <SubmitButtons id="embed" busy={task.busy} submitRef={task.submitRef} cancelRef={task.cancelRef} onCancel={() => client.cancel()}>
            埋め込む
          </SubmitButtons>
        ) : (
          <EmbedResult ref={task.resultRef} {...result} />
        )}
      </Slip>
    </Workspace>
  )
}

interface OptionsProps {
  options: Options
  setOption: <K extends keyof Options>(key: K) => (value: Options[K]) => void
}

function FileOptions({ options, setOption, detected }: OptionsProps & { detected: ImageKind | null }) {
  return (
    <>
      <div className="flex items-center gap-3">
        <Label htmlFor="kind" className="font-normal">
          画像の種類
        </Label>
        <NativeSelect id="kind" value={options.kind} onChange={(event) => setOption('kind')(event.target.value as ImageKind | '')}>
          <NativeSelectOption value="">{detected === null ? '自動' : `自動(${KIND_NAMES[detected]})`}</NativeSelectOption>
          {Object.entries(KIND_NAMES).map(([kind, name]) => (
            <NativeSelectOption key={kind} value={kind}>
              {name}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </div>
      <Check id="strip-metadata" checked={options.stripMetadata} onChange={setOption('stripMetadata')}>
        撮影場所などの情報を消す
      </Check>
      <Check id="strip-extras" checked={options.stripExtras} onChange={setOption('stripExtras')}>
        付属の動画や HDR 情報を捨てる
      </Check>
      <Check id="discard-provenance" checked={options.discardProvenance} onChange={setOption('discardProvenance')}>
        来歴情報(C2PA)を捨てる
      </Check>
    </>
  )
}

function SnsOptions({ options, setOption, edgeError }: OptionsProps & { edgeError: string }) {
  return (
    <>
      <div>
        <Check id="robust" checked={options.robust} onChange={setOption('robust')}>
          小さく縮小されても読めるようにする
        </Check>
        <p className="pl-6.5">{options.override ? '入る量は減ることがあります' : '色の変化は少し増えます'}</p>
      </div>
      <div className="flex items-center gap-3">
        <Label htmlFor="max-edge" className="shrink-0 font-normal">
          長辺の上限(px)
        </Label>
        <Input
          id="max-edge"
          inputMode="numeric"
          placeholder="なし"
          aria-describedby="edge-error"
          aria-invalid={edgeError !== ''}
          defaultValue={options.maxEdge}
          // 書いている途中で調べ直さないよう、欄を離れたときに反映する
          onBlur={(event) => event.target.value.trim() !== options.maxEdge && setOption('maxEdge')(event.target.value.trim())}
        />
      </div>
      <p id="edge-error" role="status" className="text-destructive empty:hidden">
        {edgeError}
      </p>
      <div className="flex items-center gap-2">
        <Check id="use-background" checked={options.usesBackground} onChange={setOption('usesBackground')}>
          透明な部分を塗る
        </Check>
        <input
          type="color"
          aria-label="塗る色"
          value={options.background}
          onChange={(event) => setOption('background')(event.target.value)}
          className="h-6.5 w-10 rounded-sm border border-input"
        />
      </div>
    </>
  )
}
