import { byId } from './dom.ts'
import { setUpEmbed } from './embed-view.ts'
import { setUpExtract } from './extract-view.ts'

const TABS = ['embed', 'extract'] as const

function select(name: (typeof TABS)[number]): void {
  for (const tab of TABS) {
    const button = byId<HTMLButtonElement>(`tab-${tab}`)
    button.ariaSelected = String(tab === name)
    button.tabIndex = tab === name ? 0 : -1
    byId(`panel-${tab}`).hidden = tab !== name
  }
}

for (const [i, tab] of TABS.entries()) {
  const button = byId(`tab-${tab}`)
  button.addEventListener('click', () => select(tab))
  button.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
    const other = TABS[(i + 1) % TABS.length]
    select(other)
    byId(`tab-${other}`).focus()
  })
}

// 欄の外に落とした画像を、ブラウザが開いてページを離れるのを防ぐ
for (const type of ['dragover', 'drop']) window.addEventListener(type, (event) => event.preventDefault())

setUpEmbed()
setUpExtract()
