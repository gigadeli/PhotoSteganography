import { createRoot } from 'react-dom/client'
import { App } from '@/app'
import './index.css'

// 欄の外に落とした画像を、ブラウザが開いてページを離れるのを防ぐ
for (const type of ['dragover', 'drop']) window.addEventListener(type, (event) => event.preventDefault())

createRoot(document.getElementById('root')!).render(<App />)
