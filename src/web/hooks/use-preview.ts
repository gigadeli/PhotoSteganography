import { useEffect, useRef, useState } from 'react'
import { MAX_INPUT_BYTES } from '../../core/cover.ts'
import { isSafeToPreview } from '../../core/image-info.ts'

/** 寸法を調べるために読む、先頭の長さ。大きな EXIF や ICC の後に寸法があることも多い */
const HEAD_BYTES = 4 * 1024 ** 2

export interface Size {
  width: number
  height: number
}

/**
 * 選んだ写真を表示する。大きすぎるもの、寸法のわからないものは、ブラウザに復号させない。
 * `size` は、復号できて表示しているときだけ入る。
 */
export function usePreview(file: File | null) {
  const ref = useRef<HTMLImageElement>(null)
  const [url, setUrl] = useState<string | null>(null)
  const [size, setSize] = useState<Size | null>(null)

  useEffect(() => {
    if (file === null) return
    let created: string | null = null
    let isCurrent = true
    void (async () => {
      const safe =
        file.size <= MAX_INPUT_BYTES &&
        (await file.slice(0, HEAD_BYTES).arrayBuffer().then((head) => isSafeToPreview(new Uint8Array(head)), () => false))
      if (!safe || !isCurrent) return
      created = URL.createObjectURL(file)
      setUrl(created)
    })()
    return () => {
      isCurrent = false
      setUrl(null)
      setSize(null)
      if (created !== null) URL.revokeObjectURL(created)
    }
  }, [file])

  useEffect(() => {
    const image = ref.current
    if (url === null || image === null) return
    let isCurrent = true
    image.decode().then(
      () => isCurrent && setSize({ width: image.naturalWidth, height: image.naturalHeight }),
      () => {},
    )
    return () => {
      isCurrent = false
    }
  }, [url])

  return { ref, url, size }
}
