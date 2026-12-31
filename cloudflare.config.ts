import { defineConfig } from 'cf/config'

/** GUI を静的なファイルとして公開する。サーバー側の処理は置かない */
export default defineConfig({
  worker: { name: 'photo-steganography', compatibilityDate: '2026-12-01' },
})
