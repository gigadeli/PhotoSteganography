import path from 'node:path'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig, type Plugin } from 'vite'

/** 通信をブラウザに禁じさせる(設計書 G4)。開発サーバーは更新の通知に通信を使うので、ビルド時だけ入れる */
const CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "script-src 'self' 'wasm-unsafe-eval'",
  // Worker は、この CSP を受け継ぐように blob: から作る
  'worker-src blob:',
  "style-src 'self'",
  'img-src blob: data:',
  "base-uri 'none'",
  "form-action 'none'",
].join('; ')

const forbidNetwork: Plugin = {
  name: 'forbid-network',
  apply: 'build',
  transformIndexHtml: () => [
    {
      tag: 'meta',
      attrs: { 'http-equiv': 'Content-Security-Policy', content: CONTENT_SECURITY_POLICY },
      injectTo: 'head-prepend',
    },
  ],
}

export default defineConfig({
  root: 'src/web',
  // どのパスに置いても動くようにする
  base: './',
  build: { outDir: '../../dist/web', emptyOutDir: true, target: 'es2023', modulePreload: { polyfill: false } },
  worker: { format: 'es' },
  plugins: [react(), tailwindcss(), forbidNetwork],
  resolve: { alias: { '@': path.join(import.meta.dirname, 'src/web') } },
})
