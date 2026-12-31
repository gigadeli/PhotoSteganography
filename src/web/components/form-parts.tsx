import { cn } from 'cn'
import { useState, type ComponentProps, type ReactNode, type Ref } from 'react'
import { Button, buttonVariants } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { useObjectUrl } from '@/hooks/use-object-url'
import type { Size } from '@/hooks/use-preview'
import { bytes } from '@/lib/messages'
import { RequestError } from '../client.ts'

/** 写真の板と操作の板を並べる枠。狭い画面では縦に積む */
export function Workspace({ className, ...props }: ComponentProps<'form'>) {
  return (
    <form
      noValidate
      className={cn(
        'px-3 pt-2.5 pb-8 lg:grid lg:h-full lg:grid-cols-[minmax(0,1fr)_var(--form-width)] lg:grid-rows-[minmax(0,1fr)] lg:px-6 lg:pt-5 lg:pb-7',
        className,
      )}
      {...props}
    />
  )
}

/** 操作の板。上に項目、下に実行と結果を置く */
export function Slip({ busy, rows, children }: { busy: boolean; rows: ReactNode; children: ReactNode }) {
  return (
    <div className="plate flex min-h-0 flex-col bg-(--sheet) lg:pt-14">
      {/* 処理中は、画面の設定と結果が食い違わないよう、まとめて操作できなくする */}
      <fieldset disabled={busy} className="min-h-0 min-w-0 flex-1 lg:overflow-y-auto lg:border-t">
        {rows}
      </fieldset>
      <div className="grid gap-3.5 border-t px-4 pt-4.5 pb-5.5 lg:max-h-[72%] lg:overflow-y-auto lg:px-6">{children}</div>
    </div>
  )
}

export function Row({ id, label, children }: { id: string; label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[6.1rem_minmax(0,1fr)] gap-2 border-b px-4 py-3.5 lg:px-6">
      <span id={id} className="text-sm leading-[1.83] font-semibold text-primary">
        {label}
      </span>
      <div className="grid content-start gap-2.5">{children}</div>
    </div>
  )
}

/** 選んだものに関係する 1 行だけを出す */
export const Hint = ({ children }: { children: ReactNode }) => <p className="text-sm">{children}</p>

interface ChoicesProps<T extends string> {
  /** 各選択肢の id は `<id>-<値>` になる */
  id: string
  labelledBy: string
  value: T | null
  options: Record<T, string>
  onChange: (value: T) => void
}

export function Choices<T extends string>({ id, labelledBy, value, options, onChange }: ChoicesProps<T>) {
  return (
    <RadioGroup
      aria-labelledby={labelledBy}
      value={value ?? ''}
      onValueChange={(chosen) => onChange(chosen as T)}
      className="flex flex-wrap gap-x-4 gap-y-1"
    >
      {(Object.entries(options) as [T, string][]).map(([option, label]) => (
        <div key={option} className="flex items-center gap-2">
          <RadioGroupItem id={`${id}-${option}`} value={option} />
          <Label htmlFor={`${id}-${option}`} className="text-base leading-[1.6] font-normal">
            {label}
          </Label>
        </div>
      ))}
    </RadioGroup>
  )
}

interface CheckProps {
  id: string
  checked: boolean
  onChange: (checked: boolean) => void
  children: ReactNode
}

export function Check({ id, checked, onChange, children }: CheckProps) {
  return (
    <div className="flex items-center gap-2">
      <Checkbox id={id} checked={checked} onCheckedChange={(state) => onChange(state === true)} />
      <Label htmlFor={id} className="leading-[1.6] font-normal">
        {children}
      </Label>
    </div>
  )
}

/** 選んだ写真のファイル名、寸法(表示できていれば)、サイズ */
export function PhotoCaption({ id, photo, size, problem = '' }: { id: string; photo: File | null; size: Size | null; problem?: string }) {
  if (photo === null) return <p id={id}>未選択</p>
  return (
    <p id={id} aria-live="polite" className="wrap-anywhere">
      <span className="block">{photo.name}</span>
      <span className="block text-sm tabular-nums">
        {size !== null && `${size.width}×${size.height}、`}
        {bytes(photo.size)}
      </span>
      {problem !== '' && <span className="problem block text-destructive">{problem}</span>}
    </p>
  )
}

export interface Secret {
  lock: 'passphrase' | 'public'
  passphrase: string
}

/** パスフレーズの欄。公開モードは独立した選択肢で、空欄から切り替わることはない */
export function readSecret({ lock, passphrase }: Secret, input: HTMLInputElement | null): string | null {
  if (lock === 'public') return null
  if (passphrase === '') {
    input?.focus()
    throw new RequestError('input', 'パスフレーズを入力してください')
  }
  return passphrase
}

interface SecretRowProps {
  id: 'embed' | 'extract'
  options: Record<Secret['lock'], string>
  secret: Secret
  onChange: (secret: Secret) => void
  inputRef: Ref<HTMLInputElement>
  /** 公開モードを選んだときの説明 */
  publicHint?: string
}

export function SecretRow({ id, options, secret, onChange, inputRef, publicHint }: SecretRowProps) {
  const [isShown, setShown] = useState(false)
  return (
    <Row id={`${id}-lock-label`} label="パスフレーズ">
      <Choices id={`${id}-lock`} labelledBy={`${id}-lock-label`} value={secret.lock} options={options} onChange={(lock) => onChange({ ...secret, lock })} />
      {secret.lock === 'passphrase' ? (
        <>
          <Input
            id={`${id}-passphrase`}
            ref={inputRef}
            type={isShown ? 'text' : 'password'}
            autoComplete={id === 'embed' ? 'new-password' : 'off'}
            aria-label="パスフレーズ"
            value={secret.passphrase}
            onChange={(event) => onChange({ ...secret, passphrase: event.target.value })}
          />
          <Check id={`${id}-show`} checked={isShown} onChange={setShown}>
            文字を表示
          </Check>
        </>
      ) : (
        publicHint !== undefined && <Hint>{publicHint}</Hint>
      )}
    </Row>
  )
}

interface DownloadProps {
  name: string
  data: Uint8Array
  variant?: 'default' | 'link'
  className?: string
  'aria-label'?: string
  children: ReactNode
}

/** 保存のリンク。中身を開かせないよう、種類は常に汎用のバイナリにする */
export function Download({ name, data, variant = 'default', className, children, ...props }: DownloadProps) {
  const url = useObjectUrl(data, 'application/octet-stream')
  return (
    <a href={url} download={name} className={cn(buttonVariants({ variant, size: variant === 'link' ? 'link' : 'lg' }), className)} {...props}>
      {children}
    </a>
  )
}

export interface Message {
  text: string
  isError: boolean
}

export const NO_MESSAGE: Message = { text: '', isError: false }

export function MessageLine({ id, message: { text, isError } }: { id: string; message: Message }) {
  return (
    <div id={id} role="status" data-error={isError || undefined} className={cn('empty:hidden', isError && 'text-destructive')}>
      {text}
    </div>
  )
}

interface SubmitProps {
  id: 'embed' | 'extract'
  busy: boolean
  submitRef: Ref<HTMLButtonElement>
  cancelRef: Ref<HTMLButtonElement>
  onCancel: () => void
  children: ReactNode
}

export function SubmitButtons({ id, busy, submitRef, cancelRef, onCancel, children }: SubmitProps) {
  return (
    <div className="flex items-center gap-5">
      <Button id={`${id}-submit`} ref={submitRef} type="submit" size="lg" disabled={busy} className="flex-1">
        {children}
      </Button>
      {busy && (
        <Button id={`${id}-cancel`} ref={cancelRef} type="button" variant="link" size="link" onClick={onCancel}>
          中止
        </Button>
      )}
    </div>
  )
}

export function Notes({ notes }: { notes: string[] }) {
  return (
    <ul className="grid list-disc gap-1.5 pl-4.5 text-sm marker:text-primary">
      {notes.map((note) => (
        <li key={note}>{note}</li>
      ))}
    </ul>
  )
}
