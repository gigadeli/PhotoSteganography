import { cn } from 'cn'
import { useEffect, useRef, useState } from 'react'
import { FileDrop } from '@/components/file-drop'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { useObjectUrl } from '@/hooks/use-object-url'
import type { usePreview } from '@/hooks/use-preview'

const MOUNT = 'absolute inset-3.5 lg:inset-5'
const IMAGE = `${MOUNT} size-[calc(100%-1.75rem)] object-scale-down p-3 lg:size-[calc(100%-2.5rem)] lg:p-4`

interface PhotoPlateProps {
  id: 'embed' | 'extract'
  label: string
  hint?: string
  accept: string
  disabled: boolean
  preview: ReturnType<typeof usePreview>
  onPhoto: (photo: File) => void
  /** 埋め込んだ後の画像。元の写真と切り替えて見比べる */
  output?: Uint8Array | null
}

/**
 * 写真を収める板。写真には何も重ねない(加工と誤解されるため)。
 *
 * 写真の後ろと周りは不透明な白にする。奥の色が透けると、透過画像が染まって見え、
 * わずかな色の違いも見比べにくい。透けるのは、その外側の縁だけにする。
 */
export function PhotoPlate({ id, label, hint, accept, disabled, preview, onPhoto, output = null }: PhotoPlateProps) {
  const [view, setView] = useState<'before' | 'after'>('after')
  const [decoded, setDecoded] = useState<Uint8Array | null>(null)
  // 元の写真を表示できなければ、比べられないので出さない
  const canCompare = output !== null && decoded === output && preview.size !== null
  const showsOutput = canCompare && view === 'after'

  return (
    <div className="plate mb-5.5 flex min-h-0 flex-col items-center bg-(--pane) lg:mt-12 lg:mr-6 lg:mb-0">
      <FileDrop
        id={`${id}-image`}
        accept={accept}
        aria-label={label}
        aria-describedby={`${id}-caption`}
        disabled={disabled}
        onFiles={([photo]) => onPhoto(photo)}
        className="photo grid h-[44vh] w-full place-items-center -outline-offset-8 lg:h-auto lg:min-h-0 lg:flex-1"
        overClassName="ring-4 ring-primary ring-inset"
      >
        {preview.size === null && (
          <span className="grid gap-2 p-4 text-center">
            <strong className="text-[clamp(1.75rem,3.6vw,3rem)] leading-[1.3] font-light text-primary-deep">{label}</strong>
            {hint !== undefined && <span>{hint}</span>}
          </span>
        )}
        {preview.size !== null && <span className={cn(MOUNT, 'bg-white')} />}
        {preview.url !== null && (
          <img
            id={`${id}-preview`}
            ref={preview.ref}
            src={preview.url}
            alt=""
            hidden={preview.size === null}
            // 切り替えても配置が動かないよう、場所は残したまま隠す
            className={cn(IMAGE, showsOutput && 'invisible')}
          />
        )}
        {output !== null && (
          <OutputImage
            data={output}
            onDecoded={() => {
              setDecoded(output)
              setView('after')
            }}
            className={cn(IMAGE, !showsOutput && 'invisible')}
          />
        )}
      </FileDrop>
      {canCompare && (
        <RadioGroup
          id="embed-views"
          aria-label="表示する写真"
          value={view}
          onValueChange={(value) => setView(value as 'before' | 'after')}
          className="mb-3.5 flex gap-1 lg:-mt-1 lg:mb-4"
        >
          {(['before', 'after'] as const).map((value) => (
            <label
              key={value}
              className="relative rounded-md px-4.5 py-1.5 has-focus-visible:outline-3 has-focus-visible:outline-offset-2 has-focus-visible:outline-ring has-data-[state=checked]:bg-primary has-data-[state=checked]:text-primary-foreground"
            >
              <RadioGroupItem id={`view-${value}`} value={value} className="absolute size-px opacity-0" />
              {value === 'before' ? '元の写真' : '埋め込み後'}
            </label>
          ))}
        </RadioGroup>
      )}
    </div>
  )
}

/** 実際に保存される画像 */
function OutputImage({ data, onDecoded, className }: { data: Uint8Array; onDecoded: () => void; className: string }) {
  const ref = useRef<HTMLImageElement>(null)
  const url = useObjectUrl(data, data[0] === 0x89 ? 'image/png' : 'image/jpeg')
  useEffect(() => {
    if (url === undefined) return
    let isCurrent = true
    ref.current!.decode().then(
      () => isCurrent && onDecoded(),
      () => {},
    )
    return () => {
      isCurrent = false
    }
    // onDecoded は描き直すたびに変わるが、同じ画像を復号し直す必要はない
  }, [url])
  return <img id="embed-output" ref={ref} src={url} alt="" className={className} />
}
