import { cn } from 'cn'
import { useState, type ComponentProps, type ReactNode } from 'react'

interface FileDropProps extends Omit<ComponentProps<'input'>, 'type' | 'onChange' | 'className'> {
  onFiles: (files: File[]) => void
  className?: string
  /** ファイルを重ねている間に加えるクラス */
  overClassName: string
  children: ReactNode
}

/** ファイルの選択とドラッグ&ドロップを、どちらも同じ関数で受ける */
export function FileDrop({ onFiles, className, overClassName, children, disabled, ...input }: FileDropProps) {
  const [isOver, setOver] = useState(false)
  return (
    <label
      className={cn(
        'relative has-[input:disabled]:cursor-progress has-[input:focus-visible]:outline-3 has-[input:focus-visible]:outline-ring',
        className,
        isOver && !disabled && overClassName,
      )}
      onDragOver={(event) => {
        event.preventDefault()
        setOver(true)
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(event) => {
        event.preventDefault()
        setOver(false)
        const files = [...event.dataTransfer.files]
        if (files.length > 0 && !disabled) onFiles(files)
      }}
    >
      <input
        {...input}
        type="file"
        disabled={disabled}
        className="absolute size-px opacity-0"
        onChange={(event) => {
          const files = [...(event.target.files ?? [])]
          // 同じファイルをもう一度選んでも change が起きるようにする
          event.target.value = ''
          if (files.length > 0) onFiles(files)
        }}
      />
      {children}
    </label>
  )
}
