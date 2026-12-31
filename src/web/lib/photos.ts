/** iPhone と iPad。iPad は Mac と名乗るので、指で触れる画面かどうかで見分ける */
const isIos = () =>
  /iPhone|iPad|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1)

/** 写真ライブラリへの保存を案内できるか。iOS 以外では false */
export const canSaveToPhotos = (file: File) => isIos() && navigator.canShare?.({ files: [file] }) === true

/**
 * 共有メニューを開く。Web から写真ライブラリへは直接書き込めないので、「画像を保存」を選んでもらう。
 *
 * 保存されたかどうかは知らされず、保存しても完了の通知が来ない版もある。
 * メニューを開けなかったときだけ `onFailure` を呼ぶ。
 */
export function saveToPhotos(file: File, onFailure: () => void): void {
  // 題名や文章を添えると「画像を保存」が出なくなるので、ファイルだけを渡す
  navigator.share({ files: [file] }).catch((error: unknown) => {
    if (!(error instanceof DOMException && error.name === 'AbortError')) onFailure()
  })
}
