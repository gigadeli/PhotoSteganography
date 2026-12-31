import { chromium, type Browser } from 'playwright-core'

/** インストール済みの Edge か Chrome を使う。どちらもなければ null */
export async function launchBrowser(): Promise<Browser | null> {
  for (const channel of ['msedge', 'chrome']) {
    try {
      return await chromium.launch({ channel })
    } catch {
      // 次を試す
    }
  }
  return null
}
