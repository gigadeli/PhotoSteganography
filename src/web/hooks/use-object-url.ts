import { useLayoutEffect, useState } from 'react'

/** データを指す URL。データが変わるか、使う部品が消えると、すぐに解放する */
export function useObjectUrl(data: Uint8Array, type: string): string | undefined {
  const [url, setUrl] = useState<string>()
  useLayoutEffect(() => {
    const created = URL.createObjectURL(new Blob([new Uint8Array(data)], { type }))
    setUrl(created)
    return () => URL.revokeObjectURL(created)
  }, [data, type])
  return url
}
